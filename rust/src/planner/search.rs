//! Unified Single-Objective Multi-Phase Search Engine (Rust/WASM):
//!   Pass 1: Unified 2-Seed 50-Turn Full-Battle Screening across ALL strategic archetypes
//!           (Combat, Defense, BossStrike, ChokeHold, RegroupVip, SpecialWin, SurviveHold, EscapeFlank, EscapeDirect, SafeFarm)
//!           + Automatic Multi-Phase Schedule Discovery (`early -> late`) whenever single-mode playouts hit a 0% plateau!
//!   Pass 2: Unit-Level Coordinate Ascent (depth=2 ALL units, depth=3 VIP) on top diverse finalists!
//!   Pass 3: 5-to-7 Seed TRUE Full-Battle (up to 50 turns) Verification + Turn 1-2 Crit Safety + Stage 3B 2-Unit VIP Rescue!

use std::cell::RefCell;

use crate::engine::ai::*;
use crate::engine::hex::SimState;
use crate::engine::types::*;
use crate::planner::candidates::*;
use crate::planner::context::*;
use crate::planner::playout::*;
use crate::planner::roles::*;
use crate::planner::sim::*;

#[derive(Clone, Copy, PartialEq, Eq)]
struct BattleKey {
    map_id: u16,
    width: u8,
    height: u8,
    turn_limit: u16,
    leader_slot: u8,
}

#[derive(Clone, Copy)]
struct CachedTurnPlan {
    key: BattleKey,
    turn: u16,
    schedule: PlayoutSchedule,
}

thread_local! {
    static PREV_PLAN_CACHE: RefCell<[Option<CachedTurnPlan>; 2]> = const { RefCell::new([None, None]) };
}

/// Short-horizon tactical leaf evaluator: exact MAIN.EXE physics + bounded NNUE v2 multi-head value prior.
#[inline]
fn eval_leaf(
    node: &RolloutState,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
) -> f64 {
    let mut sc = evaluate_rollout(node, inp, ctx, escape_committed, safe_farm_mode, boss_rush);
    if crate::planner::nnue::IS_TRAINED
        && !safe_farm_mode
        && node.won_turn == 0
        && node.vip_dead_turn == 0
    {
        let nv = crate::planner::nnue::evaluate_state_multi(node, inp, ctx);
        sc += crate::planner::nnue::nnue_leaf_prior(nv);
    }
    sc
}

/// Adaptive closed-loop policy selector for short lookahead turns 2..D.
fn choose_adaptive_follow_style(
    node: &RolloutState,
    follow_style: PolicyStyle,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
    depth_idx: usize,
) -> PolicyStyle {
    if escape_committed {
        return PolicyStyle::Escape;
    }
    if safe_farm_mode {
        return PolicyStyle::SafeFarm;
    }
    if follow_style == PolicyStyle::SurviveHold {
        return PolicyStyle::SurviveHold;
    }
    if follow_style == PolicyStyle::SpecialWin {
        let active_sw_mask = if node.victory_switches_expired {
            ctx.all_switch_mask & !ctx.victory_switch_mask
        } else {
            ctx.all_switch_mask
        };
        let any_sw_pending = active_sw_mask != 0
            && (node.triggered_switch_mask & active_sw_mask) != active_sw_mask;
        let any_special_alive = any_sw_pending
            || inp.duels.iter().any(|d| {
                (d.ends_battle || d.is_map_unlock || d.is_defect)
                    && node.sim.units[d.ally_slot as usize].status == status::FIELD
                    && node.sim.units[d.enemy_slot as usize].status == status::FIELD
            });
        if any_special_alive {
            return PolicyStyle::SpecialWin;
        }
    }
    if boss_rush || ctx.rem_turns - (depth_idx as i32) <= ctx.finish_buffer + 2 {
        return if ctx.boss_slot != NONE && !inp.rout_victory_only && node.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            PolicyStyle::BossStrike
        } else {
            PolicyStyle::Assault
        };
    }
    let mut vip_hp_r = 1.0f32;
    if ctx.leader_slot != NONE && node.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lo = node.sim.officer_of(ctx.leader_slot);
        vip_hp_r = (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32);
    }
    if vip_hp_r < 0.56 || node.end_avg_hp_ratio < 0.52 {
        return PolicyStyle::RegroupHeal;
    }
    if follow_style == PolicyStyle::BaitSafe && depth_idx >= 1 {
        return PolicyStyle::Assault;
    }
    if follow_style == PolicyStyle::RegroupHeal && vip_hp_r >= 0.78 && node.end_avg_hp_ratio >= 0.74 {
        return PolicyStyle::Phalanx;
    }
    follow_style
}

/// Evaluates a Turn-1 plan with `lookahead_turns` adaptive closed-loop rollout on one RNG seed.
#[allow(clippy::too_many_arguments)]
fn eval_plan_lookahead(
    root: &RolloutState,
    first_turn: &[DirectAction],
    follow_style: PolicyStyle,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    flank_escape: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
    lookahead_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    sims_run: &mut u32,
) -> (f64, RolloutState) {
    let cur_t1 = (inp.turn as usize) + 1;
    let mut spawned = [false; 64];
    let has_d0_rein = inp.turn_reinforcements.iter().enumerate().any(|(ri, r)| ri < 64 && (r.turn as usize) == cur_t1);
    let mut node = if has_d0_rein {
        let mut root_d0 = root.clone();
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == cur_t1 {
                spawned[ri] = true;
                inject_reinforcements(&inp.st, &mut root_d0.sim, rein);
                if (rein.effect_flags & 16) != 0 {
                    root_d0.victory_switches_expired = true;
                }
            }
        }
        step_full_turn(&root_d0, first_turn, inp, ctx, sc_buf, seed)
    } else {
        step_full_turn(root, first_turn, inp, ctx, sc_buf, seed)
    };
    *sims_run += 1;
    for d in 1..lookahead_turns {
        if node.won_turn > 0 || node.vip_dead_turn > 0 {
            break;
        }
        let sim_turn_1 = cur_t1 + d;
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(&inp.st, &mut node.sim, rein);
                if (rein.effect_flags & 16) != 0 {
                    node.victory_switches_expired = true;
                }
            }
        }
        let next_style = choose_adaptive_follow_style(
            &node,
            follow_style,
            inp,
            ctx,
            escape_committed,
            safe_farm_mode,
            boss_rush,
            d,
        );
        let next_plan = generate_seed_plan_with_state(inp, &node.sim, ctx, next_style, sc_buf, flank_escape, node.triggered_switch_mask);
        if next_plan.is_empty() {
            break;
        }
        node = step_full_turn(&node, &next_plan, inp, ctx, sc_buf, seed.wrapping_add((d as u32) * 997));
        *sims_run += 1;
    }
    let sc = eval_leaf(&node, inp, ctx, escape_committed, safe_farm_mode, boss_rush);
    node.score = sc;
    (sc, node)
}

/// Multi-seed Turn 1-2 tactical crit safety verification.
#[allow(clippy::too_many_arguments)]
fn verify_multi_seed(
    root: &RolloutState,
    plan: &[DirectAction],
    follow_style: PolicyStyle,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    flank_escape: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
    verify_turns: usize,
    seeds: &[u32],
    sc_buf: &mut AiScratch,
    sims_run: &mut u32,
) -> (f64, u32, f32, i32) {
    let mut scores = Vec::with_capacity(seeds.len());
    let mut vip_dead_cnt = 0u32;
    let mut min_vip_hp = 1.0f32;
    let mut exp_sum = 0.0f32;

    for &sd in seeds {
        let (sc, leaf) = eval_plan_lookahead(
            root,
            plan,
            follow_style,
            inp,
            ctx,
            escape_committed,
            flank_escape,
            safe_farm_mode,
            boss_rush,
            verify_turns,
            sd,
            sc_buf,
            sims_run,
        );
        scores.push(sc);
        if leaf.vip_dead_turn > 0 {
            vip_dead_cnt += 1;
        }
        if leaf.vip_min_hp_ratio < min_vip_hp {
            min_vip_hp = leaf.vip_min_hp_ratio;
        }
        exp_sum += leaf.weighted_exp_gained;
    }

    scores.sort_by(|a, b| a.total_cmp(b));
    let n = scores.len().max(1) as f64;
    let mean = scores.iter().sum::<f64>() / n;
    let cvar_k = scores.len().min(2).max(1);
    let cvar = scores[..cvar_k].iter().sum::<f64>() / (cvar_k as f64);
    let combined = if vip_dead_cnt > 0 {
        cvar - (vip_dead_cnt as f64) * 3_000_000.0
    } else {
        mean * 0.72 + cvar * 0.28
    };
    let avg_exp = (exp_sum / (seeds.len().max(1) as f32)).round() as i32;
    (combined, vip_dead_cnt, min_vip_hp, avg_exp)
}

/// Unified multi-seed 50-turn playout statistics accumulator (used identically across Pass 1 & Pass 3!).
#[derive(Clone, Debug)]
struct PlayoutStats {
    seeds_run: u32,
    wins: u32,
    non_exit_wins: u32,
    vip_dead: u32,
    vip_alive_turns_sum: u32,
    vip_min_hp_sum: f32,
    vip_worst_hp: f32,
    ally_deaths: u32,
    won_turn_sum: u32,
    foe_hp_sum: f32,
    boss_hp_sum: f32,
    boss_raw_dmg_sum: f32,
    boss_approach_sum: f32,
    foe_left_sum: usize,
    ally_hp_sum: f32,
    esc_dist_sum: u32,
    max_esc_prog: i32,
    switch_hits: u32,
    duel_hits: u32,
    exp_sum: f32,
    funnel_exp_sum: f32,
    items_used_sum: u32,
    nnue_win_sum: f32,
    nnue_surv_sum: f32,
    nnue_exp_sum: f32,
    nnue_cnt: u32,
}

impl PlayoutStats {
    fn new() -> Self {
        Self {
            seeds_run: 0,
            wins: 0,
            non_exit_wins: 0,
            vip_dead: 0,
            vip_alive_turns_sum: 0,
            vip_min_hp_sum: 0.0,
            vip_worst_hp: 1.0,
            ally_deaths: 0,
            won_turn_sum: 0,
            foe_hp_sum: 0.0,
            boss_hp_sum: 0.0,
            boss_raw_dmg_sum: 0.0,
            boss_approach_sum: 0.0,
            foe_left_sum: 0,
            ally_hp_sum: 0.0,
            esc_dist_sum: 0,
            max_esc_prog: 0,
            switch_hits: 0,
            duel_hits: 0,
            exp_sum: 0.0,
            funnel_exp_sum: 0.0,
            items_used_sum: 0,
            nnue_win_sum: 0.0,
            nnue_surv_sum: 0.0,
            nnue_exp_sum: 0.0,
            nnue_cnt: 0,
        }
    }

    #[inline]
    fn add_nnue(&mut self, nv: crate::planner::nnue::NnueEval) {
        self.nnue_win_sum += nv.win_prob;
        self.nnue_surv_sum += nv.surv_ratio;
        self.nnue_exp_sum += nv.exp_norm;
        self.nnue_cnt += 1;
    }

    fn add(&mut self, r: &PlayoutResult, full_horizon: usize) {
        self.seeds_run += 1;
        if r.won {
            self.wins += 1;
            if !r.won_by_early_exit {
                self.non_exit_wins += 1;
            }
            self.won_turn_sum += r.won_turn as u32;
        }
        if r.vip_dead {
            self.vip_dead += 1;
            self.vip_alive_turns_sum += r.vip_dead_turn as u32;
            self.vip_worst_hp = 0.0;
        } else {
            self.vip_alive_turns_sum += full_horizon as u32;
            self.vip_min_hp_sum += r.vip_min_hp_ratio;
            if r.vip_min_hp_ratio < self.vip_worst_hp {
                self.vip_worst_hp = r.vip_min_hp_ratio;
            }
        }
        self.ally_deaths += r.ally_deaths;
        self.foe_hp_sum += r.enemy_hp_ratio;
        self.boss_hp_sum += r.boss_hp_ratio;
        self.boss_raw_dmg_sum += r.boss_raw_dmg;
        self.boss_approach_sum += r.boss_approach;
        self.foe_left_sum += r.enemies_left;
        self.ally_hp_sum += r.ally_hp_ratio;
        self.esc_dist_sum += (r.final_escape_dist.min(500)) as u32;
        if r.max_escape_progress > self.max_esc_prog {
            self.max_esc_prog = r.max_escape_progress;
        }
        if r.switch_activated {
            self.switch_hits += 1;
        }
        if r.duel_triggered {
            self.duel_hits += 1;
        }
        self.exp_sum += r.weighted_exp;
        self.funnel_exp_sum += r.funnel_exp;
        self.items_used_sum += r.items_used as u32;
    }

    #[inline]
    fn win_pct(&self) -> u8 {
        (((self.wins as f32) / (self.seeds_run.max(1) as f32)) * 100.0).round() as u8
    }
}

/// ONE Unified Lexicographic Scorer for ALL strategic archetypes across Pass 1 & Pass 3!
///
/// Tier 0A: Turn 1-2 Crit Safety (`v_dead == 0`)
/// Tier 0B: Real 50-Turn Full-Battle Win Rate (`+2,400,000 * win_rate`), preferring non-exit wins over early escape
///          when combat/survive/special actually wins, and buffering VIP HP margin at 100% wins!
/// Tier 0C: 0%-Win Plateau:
///          - True onslaught (heavily outnumbered / VIP hurt, NOT closing out): VIP survival (+1.8M) dominates
///          - Closing out / passive garrison (e.g. 13 vs 3 or rem_turns <= 12): real enemy+boss damage dominates (+1.7M),
///            completely eliminating late-battle BaitSafe stalling timeouts!
#[allow(clippy::too_many_arguments)]
fn score_playout_stats(
    st_res: &PlayoutStats,
    style: PolicyStyle,
    is_escape_plan: bool,
    is_safe_farm_plan: bool,
    is_delayed_passive_schedule: bool,
    v_dead: u32,
    mc_sc: f64,
    exp_g: i32,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    full_horizon: usize,
    any_non_escape_wins: bool,
    best_combat_vip_dead: u32,
    any_proven_safe_farm: bool,
    best_win_deaths: f64,
) -> f64 {
    let k = (st_res.seeds_run.max(1)) as f64;
    let win_rate = (st_res.wins as f64) / k;
    let non_exit_rate = (st_res.non_exit_wins as f64) / k;
    let vip_surv_rate = (st_res.seeds_run.saturating_sub(st_res.vip_dead) as f64) / k;
    let vip_horizon_ratio = (st_res.vip_alive_turns_sum as f64) / (k * (full_horizon.max(1) as f64));
    let avg_vip_min_hp = (st_res.vip_min_hp_sum as f64) / k;
    let worst_vip_hp = st_res.vip_worst_hp as f64;
    let avg_deaths = (st_res.ally_deaths as f64) / k;
    let avg_won_turn = if st_res.wins > 0 {
        (st_res.won_turn_sum as f64) / (st_res.wins as f64)
    } else {
        full_horizon as f64
    };
    let avg_foe_hp = (st_res.foe_hp_sum as f64) / k;
    let avg_boss_hp = (st_res.boss_hp_sum as f64) / k;
    let avg_foe_left = (st_res.foe_left_sum as f64) / k;
    let avg_ally_hp = (st_res.ally_hp_sum as f64) / k;
    let avg_esc_dist = (st_res.esc_dist_sum as f64) / k;
    let switch_rate = (st_res.switch_hits as f64) / k;
    let avg_full_exp = (st_res.exp_sum as f64) / k;
    let avg_funnel_exp = (st_res.funnel_exp_sum as f64) / k;

    let our_cnt = ctx.tracked_ours.len();
    let rein_total: usize = inp.turn_reinforcements.iter().map(|r| r.spawn_count as usize).sum();
    let projected = ctx.init_enemy_count + rein_total;
    let outnumbered = projected >= ((our_cnt * 2) + 2).max(9)
        || (inp.rout_victory_only
            && ctx.total_team_hp_items == 0
            && ctx.escape_reachable
            && !inp.escape_coords.is_empty()
            && projected >= our_cnt + 4
            && projected * 3 >= our_cnt * 5);
    let boss_guards_exit = ctx.boss_slot != NONE
        && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD
        && inp.escape_coords.iter().any(|&(ex, ey)| {
            manhattan(
                inp.sim.units[ctx.boss_slot as usize].x as usize,
                inp.sim.units[ctx.boss_slot as usize].y as usize,
                ex as usize,
                ey as usize,
            ) == 0
        });
    let esc_outnumbered = ctx.escape_reachable && !inp.escape_coords.is_empty() && !boss_guards_exit && outnumbered;
    let avg_vip_alive_turns = (st_res.vip_alive_turns_sum as f64) / k;
    let esc_single_t2_fluke = esc_outnumbered
        && !any_non_escape_wins
        && is_escape_plan
        && style == PolicyStyle::Escape
        && st_res.seeds_run >= 2
        && st_res.max_esc_prog > 0
        && avg_vip_alive_turns >= 2.0
        && v_dead <= if st_res.seeds_run >= 5 { 3 } else { 1 };

    // Tier 0A: Immediate Turn 1-2 VIP crit safety (non-negotiable!)
    if v_dead > 0 && win_rate < 0.25 && !esc_single_t2_fluke {
        return -5_000_000.0 * (v_dead as f64)
            + win_rate * 1_200_000.0
            + vip_surv_rate * 500_000.0
            + vip_horizon_ratio * 300_000.0
            + mc_sc * 0.25;
    }

    let damage_progress = (1.0 - avg_foe_hp).clamp(0.0, 1.0);
    let boss_progress = (1.0 - avg_boss_hp).clamp(0.0, 1.0);
    // Separate TRUE onslaught crisis from closing-out / passive HOLD garrison push (fixes castle siege timeouts!)
    // NEVER classify an outnumbered escape map (e.g. 1v16 Mai or 3v20 Habi) as "closing out a passive garrison"!
    let closing_out = !is_escape_plan
        && !esc_outnumbered
        && (ctx.rem_turns <= 12
            || ctx.pace_ratio >= 0.56
            || our_cnt >= ctx.init_enemy_count * 2
            || ctx.init_enemy_count <= 5
            || (ctx.nearby_charging_enemies <= (our_cnt / 3).max(1)
                && ctx.avg_squad_hp_ratio >= 0.65
                && ctx.vip_hp_ratio >= 0.72));
    let true_onslaught = !closing_out
        && (is_escape_plan
            || esc_outnumbered
            || ctx.nearby_charging_enemies >= (our_cnt / 2).max(3)
            || ctx.vip_hp_ratio < 0.68);

    let horizon_cap = (full_horizon.min(25).max(1)) as f64;
    let vip_horizon_capped = (avg_vip_alive_turns.min(horizon_cap)) / horizon_cap;

    let exit_win_rate = (st_res.wins.saturating_sub(st_res.non_exit_wins) as f64) / k;
    let won_by_exit_cleanly = win_rate >= 0.99 && exit_win_rate >= 0.99;
    let exit_has_higher_bonus = inp.exit_bonus_exp > inp.combat_bonus_exp;
    let is_safe_farm = is_safe_farm_plan
        && !is_escape_plan
        && !won_by_exit_cleanly
        && (ctx.safe_farm_allowed || (inp.allow_farm_now && !ctx.has_victory_switches));
    let proven_clean_win = win_rate >= 0.99 && worst_vip_hp >= 0.25 && !is_escape_plan && !won_by_exit_cleanly;
    let death_cap = (best_win_deaths + 0.45).max(0.60);
    let proven_safe_farm = is_safe_farm && proven_clean_win && avg_deaths <= death_cap && ctx.rem_turns > 5;
    let proven_esc_farm = (is_escape_plan || won_by_exit_cleanly)
        && inp.preferred_victory != 1
        && inp.allow_farm_now
        && win_rate >= 0.99
        && v_dead == 0
        && worst_vip_hp >= (if is_safe_farm_plan { 0.22 } else { 0.25 })
        && avg_won_turn <= (full_horizon as f64) + (if is_safe_farm_plan { 0.01 } else { -1.0 })
        && avg_deaths <= (best_win_deaths + 0.50).max(0.60)
        && (ctx.total_team_hp_items > 0 || avg_deaths <= 1.0)
        && (is_safe_farm_plan
            || matches!(
                style,
                PolicyStyle::Phalanx | PolicyStyle::BaitSafe | PolicyStyle::Assault | PolicyStyle::SafeFarm | PolicyStyle::BossStrike
            ));
    let raw_exit_bonus_win = is_escape_plan
        && style == PolicyStyle::Escape
        && exit_has_higher_bonus
        && inp.preferred_victory != 1
        && inp.allow_farm_now
        && win_rate >= 0.99
        && v_dead == 0
        && worst_vip_hp >= 0.22
        && avg_won_turn + 0.4 <= (full_horizon as f64);
    let exp_win_mode = proven_clean_win
        && !ctx.has_victory_switches
        && (any_proven_safe_farm
            || (inp.allow_farm_now
                && (inp.survive_victory_turn > 0
                    || (ctx.rem_turns > 6 && avg_won_turn + 3.0 <= (full_horizon as f64)))));

    let mut sc = win_rate * 2_400_000.0;

    if win_rate > 0.0 {
        sc += vip_surv_rate * 450_000.0 + vip_horizon_ratio * 250_000.0;
        let passive_esc_delay = matches!(style, PolicyStyle::BaitSafe | PolicyStyle::RegroupHeal | PolicyStyle::ChokeHold);
        let killable_init_foes = (PLAYER_SLOTS..UNIT_SLOTS)
            .filter(|&es| {
                if inp.sim.units[es].status != status::FIELD {
                    return false;
                }
                let es_u8 = es as u8;
                let prot_boss = !inp.rout_victory_only
                    && es_u8 == ctx.boss_slot
                    && (inp.exit_bonus_exp > inp.combat_bonus_exp || inp.directive.win_method == 1);
                !prot_boss && !inp.directive.is_keep_alive(es_u8)
            })
            .count();
        let dir_target_rem = if inp.directive.closeout_turn > inp.turn.saturating_add(1) {
            inp.directive.closeout_turn.saturating_sub(inp.turn.saturating_add(1)) as f64
        } else {
            (full_horizon as f64) - 4.0
        };
        let premature_dir_escape = inp.directive.active
            && inp.directive.phase == 0
            && inp.directive.forbid_early_end()
            && !inp.directive.is_closeout(inp.turn.saturating_add(1))
            && style == PolicyStyle::Escape
            && exit_win_rate >= 0.99
            && killable_init_foes >= 2
            && avg_foe_left >= 2.0
            && avg_won_turn + 3.0 < dir_target_rem;
        // Prefer full combat / survive / special victory when it ALSO wins, EXCEPT when the exit
        // objective itself carries a strictly higher DATA kind=4 team EXP bonus (e.g. +50 all allies)!
        if inp.preferred_victory != 1
            && !exit_has_higher_bonus
            && (!esc_outnumbered || (non_exit_rate >= 0.99 && worst_vip_hp >= 0.50 && avg_deaths <= 1.5))
        {
            sc += non_exit_rate * 260_000.0;
        } else if exit_has_higher_bonus
            && !premature_dir_escape
            && inp.preferred_victory != 1
            && inp.allow_farm_now
            && win_rate >= 0.99
            && v_dead == 0
            && avg_deaths <= best_win_deaths + 0.50
            && (ctx.total_team_hp_items > 0 || avg_deaths <= 0.50)
        {
            sc += exit_win_rate * 55_000.0;
        }
        // Time-consistency (anti-Zeno): penalize passive Escape delays heavily, while allowing proven
        // 100%-win active FightThenEscape schedules that earn materially higher EXP before cleanly exiting!
        let dir_fight_then_exit_ok = inp.directive.active
            && inp.directive.forbid_early_end()
            && !inp.directive.is_closeout(inp.turn.saturating_add(1))
            && !passive_esc_delay
            && killable_init_foes >= 2
            && win_rate >= 0.99
            && v_dead == 0
            && worst_vip_hp >= 0.40
            && avg_deaths <= best_win_deaths + 0.20;
        if (is_escape_plan || won_by_exit_cleanly) && style != PolicyStyle::Escape {
            sc -= if (proven_esc_farm && (ctx.total_team_hp_items > 0 || !passive_esc_delay)) || dir_fight_then_exit_ok {
                if exit_has_higher_bonus || dir_fight_then_exit_ok {
                    0.0
                } else {
                    8_000.0
                }
            } else if passive_esc_delay && win_rate >= 0.80 && ctx.vip_hp_ratio >= 0.65 {
                320_000.0
            } else if win_rate >= 0.80 {
                140_000.0
            } else {
                220_000.0
            };
        }
        // Pure 100%-win tiebreaker: cushion VIP HP safely away from crit cliffs!
        // When we have a 100%-clean non-escape win with room to grow EXP, cap avg_vip_min_hp so
        // healable safe farming/sweeping never loses to a premature 3-turn rush duel!
        if win_rate >= 0.99 {
            let vip_hp_credit = if exp_win_mode || proven_esc_farm || (exit_has_higher_bonus && inp.allow_farm_now) {
                avg_vip_min_hp.min(if any_proven_safe_farm { 0.65 } else { 0.68 })
            } else {
                avg_vip_min_hp
            };
            sc += vip_hp_credit * 55_000.0;
            if worst_vip_hp < 0.35 {
                sc -= (0.35 - worst_vip_hp) * 110_000.0;
            }
        }
    } else if is_escape_plan {
        // 0%-win Escape evaluation: normalized [0..1] escape progress on the same scale as Combat damage_progress!
        // Penalize zero-progress corner hiding so VIP actually pushes toward the exit instead of pacing until timeout!
        let esc_stall_mult = if st_res.max_esc_prog <= 0 { 0.55 } else { 1.0 };
        sc += (vip_surv_rate * 950_000.0 + vip_horizon_capped * 850_000.0) * esc_stall_mult;
        let init_ed = (ctx.init_escape_dist.max(1) as f64).min(500.0);
        if avg_esc_dist < 500.0 {
            let esc_prog = ((init_ed - avg_esc_dist) / init_ed).clamp(-0.25, 1.0);
            let prog_w = if ctx.rem_turns <= ctx.escape_turns_needed + 5 {
                1_050_000.0
            } else if outnumbered {
                820_000.0
            } else {
                740_000.0
            };
            sc += esc_prog * prog_w;
        }
        sc += (st_res.max_esc_prog.max(0) as f64) * 14_000.0;
        if style == PolicyStyle::Escape && st_res.max_esc_prog > 0 {
            sc += if outnumbered { 135_000.0 } else { 95_000.0 };
        } else if style != PolicyStyle::Escape {
            sc -= 550_000.0; // Never let a 0%-win delayed Combat->Escape schedule walk VIP backward on Turn 1!
        }
        // Never flee needlessly on 0% plateau when preferred_victory != exit and combat keeps VIP alive!
        if inp.preferred_victory != 1 {
            if any_non_escape_wins {
                sc -= 600_000.0;
            } else if best_combat_vip_dead == 0 && !outnumbered && ctx.rem_turns > ctx.escape_turns_needed + 6 {
                sc -= 320_000.0;
            }
        }
    } else if true_onslaught {
        let hopeless_combat_escape = esc_outnumbered
            && !any_non_escape_wins
            && (inp.preferred_victory == 1
                || inp.rout_victory_only
                || projected >= ((our_cnt * 2) + 2));
        let squad_surv_ratio = (((our_cnt as f64) - avg_deaths).max(0.0) / (our_cnt.max(1) as f64)).clamp(0.0, 1.0);
        let corner_stall_mult = if esc_outnumbered && damage_progress < 0.35 {
            0.42
        } else if esc_outnumbered && damage_progress < 0.55 {
            0.65
        } else {
            1.0
        };
        let reckless_boss_chip = ctx.init_enemy_count >= 10
            && ctx.rem_turns > ctx.finish_buffer + 12
            && avg_deaths >= 3.0;
        let bp_eff = if reckless_boss_chip { boss_progress * 0.45 } else { boss_progress };
        if esc_outnumbered {
            sc += (vip_surv_rate * 950_000.0 + vip_horizon_capped * 850_000.0) * corner_stall_mult;
            sc += damage_progress * 420_000.0 + bp_eff * 180_000.0;
        } else {
            // Anti-abandonment onslaught: never sacrifice the whole squad just to hide VIP in a corner for 3 extra turns!
            let abandon_mult = 0.45 + 0.55 * squad_surv_ratio.max(damage_progress);
            sc += vip_surv_rate * 950_000.0 + vip_horizon_capped * 850_000.0 * abandon_mult;
            sc += damage_progress * 680_000.0 + bp_eff * 220_000.0;
        }
        sc -= avg_foe_left * 18_000.0;
        sc += avg_ally_hp * 55_000.0;
        if hopeless_combat_escape {
            sc -= 900_000.0;
        }
    } else {
        // Closing out or passive garrison: real enemy & boss destruction strictly dominates!
        // Survival credit scales strictly with damage_progress (ZERO free points for 0-damage stalling!).
        let boss_clock_rush = ctx.boss_slot != NONE
            && !inp.rout_victory_only
            && ctx.rem_turns <= ctx.finish_buffer + 6;
        let reckless_boss_chip = ctx.init_enemy_count >= 10
            && ctx.rem_turns > ctx.finish_buffer + 12
            && avg_deaths >= 3.0;
        let bp_eff = if reckless_boss_chip { boss_progress * 0.45 } else { boss_progress };
        let avg_boss_approach = (st_res.boss_approach_sum as f64) / k;
        let avg_boss_raw = ((st_res.boss_raw_dmg_sum as f64) / k).min(2.0);
        if boss_clock_rush {
            let boss_app_term = if boss_progress < 0.08 && avg_boss_raw < 0.12 {
                avg_boss_approach * 380_000.0
            } else {
                0.0
            };
            sc += boss_progress * 1_450_000.0 + avg_boss_raw * 340_000.0 + boss_app_term + damage_progress * 420_000.0;
            sc -= avg_foe_left * 18_000.0;
            let eff_prog = boss_progress.max(damage_progress).max((avg_boss_raw * 0.5).min(1.0));
            sc += eff_prog * (vip_surv_rate * 340_000.0 + vip_horizon_ratio * 180_000.0);
            if damage_progress < 0.04 && avg_boss_raw < 0.05 && avg_boss_approach <= 0.02 {
                sc -= 220_000.0; // Never stall at 0 damage outside a recovery fortress with the clock running out!
            }
        } else {
            let need_boss_march = ctx.boss_slot != NONE
                && !inp.rout_victory_only
                && boss_progress < 0.10
                && avg_boss_raw < 0.12
                && ctx.rem_turns <= (((inp.turn_limit as i32) * 3) / 5).max(16);
            let mid_boss_app = if need_boss_march {
                avg_boss_approach * 420_000.0
            } else {
                0.0
            };
            let dmg_w = if need_boss_march && ctx.rem_turns <= ((inp.turn_limit as i32) / 2).max(12) {
                880_000.0
            } else {
                1_150_000.0
            };
            sc += damage_progress * dmg_w + bp_eff * 520_000.0 + avg_boss_raw * 110_000.0 + mid_boss_app;
            sc -= avg_foe_left * 42_000.0;
            sc += damage_progress * (vip_surv_rate * 340_000.0 + vip_horizon_ratio * 180_000.0);
        }
        sc += avg_ally_hp * 50_000.0;
    }
    if v_dead > 0 {
        sc -= (v_dead as f64) * 450_000.0;
    }
    // Anti-Zeno stall guard: never let a delayed passive schedule (e.g. RegroupHeal/BaitSafe -> SiegeBreach/BossRush)
    // stall Turn 1 when the squad is healthy OR when the battle clock is running out! (Preserves all 100%-win schedules!)
    if win_rate < 0.99
        && is_delayed_passive_schedule
        && ctx.vip_hp_ratio >= 0.76
        && ctx.avg_squad_hp_ratio >= 0.70
        && (win_rate == 0.0
            || ctx.nearby_charging_enemies == 0
            || (ctx.vip_hp_ratio >= 0.92 && ctx.avg_squad_hp_ratio >= 0.90))
    {
        sc -= if win_rate == 0.0 {
            220_000.0
        } else if ctx.vip_hp_ratio >= 0.92 && ctx.avg_squad_hp_ratio >= 0.90 {
            420_000.0
        } else {
            180_000.0
        };
    } else if win_rate == 0.0
        && closing_out
        && !is_escape_plan
        && matches!(style, PolicyStyle::BaitSafe | PolicyStyle::RegroupHeal | PolicyStyle::ChokeHold)
        && ctx.vip_hp_ratio >= 0.62
        && v_dead == 0
    {
        sc -= 260_000.0;
    }

    // Tier 1: Ally survival, tempo, and map switches / gate unlocks
    let death_w = if exp_win_mode || ((proven_esc_farm || raw_exit_bonus_win) && exit_has_higher_bonus) {
        110_000.0
    } else if win_rate > 0.0 || is_escape_plan {
        65_000.0
    } else if closing_out {
        14_000.0
    } else if !esc_outnumbered {
        52_000.0
    } else {
        26_000.0
    };
    sc -= avg_deaths * death_w;
    if win_rate > 0.0 {
        if proven_safe_farm {
            // Zero turn-count penalty on proven 100%-win SafeFarm, EXCEPT keep a 1-turn clock safety buffer!
            let sf_floor = (full_horizon as f64) - 1.0;
            if inp.survive_victory_turn == 0 && avg_won_turn > sf_floor {
                sc -= (avg_won_turn - sf_floor) * 35_000.0;
            }
        } else if exp_win_mode || proven_esc_farm || raw_exit_bonus_win {
            sc -= avg_won_turn * 40.0;
            let margin_floor = (full_horizon as f64) - if proven_esc_farm && is_safe_farm_plan { 0.0 } else { 4.0 };
            if inp.survive_victory_turn == 0 && avg_won_turn > margin_floor {
                sc -= (avg_won_turn - margin_floor) * 18_000.0;
            }
        } else {
            sc -= avg_won_turn * 1_600.0;
        }
    }
    let has_untriggered_switch = inp.treasures.iter().any(|tr| tr.is_switch)
        || inp.duels.iter().any(|d| d.is_map_unlock && inp.sim.units[d.enemy_slot as usize].status == status::FIELD);
    if has_untriggered_switch {
        sc += switch_rate * 190_000.0;
    }

    // Tier 2: Short-term Turn 1-2 tactical precision tiebreaker
    // ALWAYS clamp mc_sc on 100%-win plans so a 2-turn `won_turn` (+1M) NEVER hijacks real full-battle EXP!
    let tac_contrib = if win_rate >= 0.99 {
        mc_sc.clamp(-40_000.0, 40_000.0) * 0.12
    } else if win_rate > 0.0 {
        mc_sc.clamp(-120_000.0, 120_000.0) * 0.20
    } else if v_dead == 0 || esc_single_t2_fluke {
        mc_sc.clamp(-320_000.0, 320_000.0) * 0.50
    } else {
        mc_sc * 0.50
    };
    sc += tac_contrib;

    // Tier 2B: Learned NNUE v2 Multi-Head Bounded Prior (strictly in [-113k, +113k] -> Z3 Theorem 12):
    // Guides 0%-win crisis plateaus & close ties toward high-win, high-survival cohesive lines without ever
    // overriding a strictly higher full-horizon win count or interfering with proven SafeFarm EXP!
    if st_res.nnue_cnt > 0 && !is_safe_farm && !proven_safe_farm {
        let nc = st_res.nnue_cnt as f32;
        let avg_nv = crate::planner::nnue::NnueEval {
            win_prob: st_res.nnue_win_sum / nc,
            surv_ratio: st_res.nnue_surv_sum / nc,
            exp_norm: st_res.nnue_exp_sum / nc,
        };
        let scale = if win_rate >= 0.99 { 0.25 } else { 1.0 };
        sc += crate::planner::nnue::nnue_playout_prior(avg_nv) * scale;
    }

    // Tier 3: Real Full-Battle EXP Growth (drives Lv.99 snowball strictly on proven 100%-win plans!)
    if proven_esc_farm || (exp_win_mode && !exit_has_higher_bonus) {
        sc += avg_funnel_exp * 220.0;
    } else if raw_exit_bonus_win {
        sc += avg_funnel_exp * 145.0;
    } else if exp_win_mode {
        sc += avg_funnel_exp * 110.0;
    } else if is_escape_plan {
        sc += avg_full_exp * 4.0;
    } else {
        sc += avg_full_exp * 38.0;
    }
    // Conserve finite gold-bought healing items across multi-battle campaign ONLY between equally safe 100%-win plans!
    if win_rate >= 0.99 && worst_vip_hp >= 0.50 && avg_deaths <= best_win_deaths + 0.1 && ctx.total_team_hp_items > 0 {
        let avg_items = (st_res.items_used_sum as f64) / k;
        let item_cost = if ctx.total_team_hp_items <= 6 {
            3_600.0
        } else if ctx.total_team_hp_items <= 12 {
            1_200.0
        } else {
            250.0
        };
        sc -= avg_items * item_cost;
    }
    if proven_safe_farm {
        sc += (exp_g as f64) * 95.0;
    } else if style == PolicyStyle::SafeFarm && (win_rate < 0.99 || v_dead > 0 || worst_vip_hp < 0.25) {
        // HARD INVARIANT: SafeFarm MUST NEVER execute unless it has PROVEN 100% win + safe VIP HP!
        sc -= 500_000.0;
    }

    // LLM StrategicDirective Steering (ONLY among proven 100%-win VIP-safe schedules — NEVER sacrifices battle victory!):
    if inp.directive.active && win_rate >= 0.99 && v_dead == 0 {
        let dir = &inp.directive;
        let dir_closeout = dir.is_closeout(inp.turn.saturating_add(1));
        let killable_init_foes_dir = (PLAYER_SLOTS..UNIT_SLOTS)
            .filter(|&es| {
                if inp.sim.units[es].status != status::FIELD {
                    return false;
                }
                let es_u8 = es as u8;
                let prot_boss = !inp.rout_victory_only
                    && es_u8 == ctx.boss_slot
                    && (inp.exit_bonus_exp > inp.combat_bonus_exp || dir.win_method == 1);
                !prot_boss && !dir.is_keep_alive(es_u8)
            })
            .count();
        let target_rem_dir = if dir.closeout_turn > inp.turn.saturating_add(1) {
            dir.closeout_turn.saturating_sub(inp.turn.saturating_add(1)) as f64
        } else {
            (full_horizon as f64) - 4.0
        };
        let premature_dir_escape = dir.phase == 0
            && dir.forbid_early_end()
            && !dir_closeout
            && style == PolicyStyle::Escape
            && exit_win_rate >= 0.99
            && killable_init_foes_dir >= 2
            && avg_foe_left >= 2.0
            && avg_won_turn + 3.0 < target_rem_dir;
        if dir.win_method == 1 && !premature_dir_escape {
            sc += exit_win_rate * 95_000.0;
        } else if dir.win_method == 2 {
            sc += ((st_res.duel_hits as f64) / k) * 65_000.0;
        }
        // During CLEAR_THREATS with forbid_early_end on an exit-capable battle, penalize premature
        // pure-Escape castle sprints (capped < 1 ally death so safe 0-death Escape always beats risky fights!)
        // without distorting proven_esc_farm / BaitSafe scoring balance on multi-wave exit maps.
        if premature_dir_escape
            && ctx.escape_reachable
            && !inp.escape_coords.is_empty()
            && worst_vip_hp >= 0.40
            && avg_deaths <= best_win_deaths + 0.20
        {
            // Strictly <= 55,000 (< 1 ally death 65k/110k) so safe 0-death Escape ALWAYS beats any risky fighting plan!
            sc -= (target_rem_dir - avg_won_turn).min(10.0) * 5_500.0;
        }
        if matches!(dir.phase, 1 | 2) && !dir_closeout && avg_deaths <= best_win_deaths + 0.25 {
            sc += avg_funnel_exp * 340.0 + avg_full_exp * 160.0;
            if dir.closeout_turn > inp.turn.saturating_add(1) {
                let target_rem = dir.closeout_turn.saturating_sub(inp.turn.saturating_add(1)) as f64;
                if avg_won_turn + 2.0 < target_rem && (!is_escape_plan || avg_foe_left >= 2.0) {
                    sc -= (target_rem - avg_won_turn).min(12.0) * 7_500.0;
                }
            }
        }
        if dir.save_consumables() && !dir_closeout && worst_vip_hp >= 0.45 && avg_deaths <= best_win_deaths + 0.1 {
            sc -= ((st_res.items_used_sum as f64) / k) * 4_500.0;
        }
    }
    sc
}

/// Shared goal-map & RolePlan builder for Coordinate Ascent and Stage 3B Rescue (eliminates boilerplate duplication!).
struct SearchMaps {
    tm: ThreatMap,
    goal_maps: [Option<Vec<u16>>; 4],
    rec_maps: [Option<Vec<u16>>; 4],
    spec: SpecialAssignments,
    role_plan: SquadRolePlan,
    escort_center: Option<(usize, usize)>,
    vip_pos: Option<(usize, usize)>,
    vip_hp_ratio: f32,
    vip_front_dist: u16,
    focus_slot: u8,
}

fn build_search_maps(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    plan_slots: &[u8],
    escape_committed: bool,
    flank_escape: bool,
) -> SearchMaps {
    let st = &inp.st;
    let enemy_slots = get_alive_enemies(sim);
    let tm = crate::planner::context::compute_threat_map_with_wakeups(
        st,
        sim,
        &enemy_slots,
        crate::planner::context::waking_now_mask(inp),
    );
    let spec = compute_special_assignments(inp, sim, ctx, &tm, style, plan_slots, 0);

    let locked_sw = locked_gate_switch_goals(inp, sim, ctx, 0);
    let goals: Vec<(usize, usize)> = if (escape_committed || style == PolicyStyle::Escape) && !inp.escape_coords.is_empty() {
        inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
    } else if style == PolicyStyle::SpecialWin {
        if !spec.special_goals.is_empty() {
            spec.special_goals.clone()
        } else {
            enemy_slots.iter().map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize)).collect()
        }
    } else if style == PolicyStyle::SurviveHold {
        let mut hg = Vec::new();
        for ne in &inp.npc_exits {
            if (ne.slot as usize) < PLAYER_SLOTS && sim.units[ne.slot as usize].status == status::FIELD {
                let nu = &sim.units[ne.slot as usize];
                hg.push((nu.x as usize, nu.y as usize));
            }
        }
        if hg.is_empty() && ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
            let lu = &sim.units[ctx.leader_slot as usize];
            hg.push((lu.x as usize, lu.y as usize));
        }
        hg
    } else if style == PolicyStyle::RegroupVip && ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &sim.units[ctx.leader_slot as usize];
        vec![(lu.x as usize, lu.y as usize)]
    } else if style == PolicyStyle::ChokeHold && !ctx.choke_coords.is_empty() {
        let mut sc: Vec<(usize, usize)> = ctx
            .choke_coords
            .iter()
            .copied()
            .filter(|&(cx, cy)| tm.cell_enemy_count[cy * st.width + cx] <= 2)
            .collect();
        if sc.is_empty() {
            sc = ctx.choke_coords.clone();
        }
        sc
    } else if let Some(ref swg) = locked_sw {
        swg.clone()
    } else if style == PolicyStyle::BossStrike && ctx.boss_slot != NONE && sim.units[ctx.boss_slot as usize].status == status::FIELD {
        let bu = &sim.units[ctx.boss_slot as usize];
        vec![(bu.x as usize, bu.y as usize)]
    } else {
        enemy_slots.iter().map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize)).collect()
    };

    let flank_extra = if flank_escape
        && (escape_committed || style == PolicyStyle::Escape || style == PolicyStyle::SpecialWin)
        && !goals.is_empty()
    {
        Some(build_escape_threat_cost(inp, sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, ctx.total_team_hp_items == 0))
    } else if !flank_escape && (escape_committed || style == PolicyStyle::Escape) && !inp.ambushes.is_empty() && !goals.is_empty() {
        Some(build_ambush_only_cost(st, &ctx.ambush_threat, &goals))
    } else {
        None
    };

    let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    for &s in plan_slots {
        let mt = sim.move_type_of(&sim.units[s as usize]);
        if goal_maps[mt].is_none() && !goals.is_empty() {
            let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goals, mt, false, flank_extra.as_deref());
            let u = &sim.units[s as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goals, mt, true, flank_extra.as_deref());
            }
            goal_maps[mt] = Some(m);
        }
    }

    let mut rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    if (style == PolicyStyle::RegroupHeal || style == PolicyStyle::SurviveHold || style == PolicyStyle::SpecialWin || ctx.total_team_hp_items <= 2)
        && !ctx.all_rec_coords.is_empty()
    {
        let mut safe_rec: Vec<(usize, usize)> = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(x, y)| tm.cell_enemy_count[y * st.width + x] == 0 && !ctx.ambush_cells[y * st.width + x])
            .collect();
        if safe_rec.is_empty() {
            safe_rec = ctx
                .all_rec_coords
                .iter()
                .copied()
                .filter(|&(x, y)| tm.cell_enemy_count[y * st.width + x] <= 1)
                .collect();
        }
        if !safe_rec.is_empty() {
            for &s in plan_slots {
                let mt = sim.move_type_of(&sim.units[s as usize]);
                if rec_maps[mt].is_none() {
                    rec_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, &safe_rec, mt, false, None));
                }
            }
        }
    }

    let vip_goal_map = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let vmt = sim.move_type_of(&sim.units[ctx.leader_slot as usize]);
        goal_maps[vmt].as_deref()
    } else {
        None
    };
    let role_plan = build_squad_role_plan(inp, sim, ctx, &tm, style, plan_slots, &enemy_slots, vip_goal_map);
    let escort_center = compute_vip_rear_anchor(st, sim, ctx, &tm, plan_slots, &enemy_slots);
    let (vip_pos, vip_hp_ratio) = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &sim.units[ctx.leader_slot as usize];
        let lo = sim.officer_of(ctx.leader_slot);
        (Some((lu.x as usize, lu.y as usize)), (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32))
    } else {
        (None, 1.0)
    };
    let focus_slot = if role_plan.focus_target != NONE {
        role_plan.focus_target
    } else {
        pick_focus_target(inp, sim, ctx, plan_slots, &role_plan.vip_pursuers, style)
    };
    let mut vip_front_dist = 0xffffu16;
    for &s in plan_slots {
        if !ctx.is_vip(s) {
            let u = &sim.units[s as usize];
            let mt = sim.move_type_of(u);
            if let Some(ref gm) = goal_maps[mt] {
                let d = gm[u.y as usize * st.width + u.x as usize];
                if d < vip_front_dist {
                    vip_front_dist = d;
                }
            }
        }
    }

    SearchMaps {
        tm,
        goal_maps,
        rec_maps,
        spec,
        role_plan,
        escort_center,
        vip_pos,
        vip_hp_ratio,
        vip_front_dist,
        focus_slot,
    }
}

/// Pass 2: Unit-Level Coordinate Ascent (depth=2 ALL units, depth=3 VIP) + Emergency 2-Unit Rescue!
#[allow(clippy::too_many_arguments)]
fn run_coordinate_ascent(
    root: &RolloutState,
    init_plan: &[DirectAction],
    style: PolicyStyle,
    schedule: PlayoutSchedule,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    flank_escape: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
    seeds: &[u32],
    rounds: usize,
    sc_buf: &mut AiScratch,
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> Vec<DirectAction> {
    let st = &inp.st;
    let plan_slots: Vec<u8> = init_plan.iter().map(|a| a.slot).collect();
    let maps = build_search_maps(inp, &root.sim, ctx, style, &plan_slots, escape_committed, flank_escape);
    let mut grid_buf = vec![NONE; st.width * st.height];

    let mut unit_cands: Vec<(u8, Vec<DirectAction>)> = Vec::with_capacity(init_plan.len());
    let enrich_cross_style = !safe_farm_mode && style != PolicyStyle::SurviveHold;
    let spec_mode_0: u8 = match schedule.mode_at(0) {
        PlayoutMode::BossRushDirect => 1,
        PlayoutMode::SiegePush => 2,
        PlayoutMode::SafeKite => 3,
        PlayoutMode::FunnelPhalanx => 4,
        PlayoutMode::SafeBossCorridor => 5,
        PlayoutMode::EscapeRearguard => 6,
        PlayoutMode::FortressHold => 7,
        PlayoutMode::TacticBurn => 8,
        PlayoutMode::ExitHoldFarm => 9,
        _ => 0,
    };
    for a in init_plan {
        let mt = root.sim.move_type_of(&root.sim.units[a.slot as usize]);
        let unit_goal = if spec_mode_0 == 9 && ctx.can_trigger_exit(inp, a.slot) && ctx.escape_map.is_some() {
            ctx.escape_map.as_deref()
        } else {
            maps.goal_maps[mt].as_deref()
        };
        let uctx = UnitGenCtx {
            goal_dist: unit_goal,
            rec_dist: maps.rec_maps[mt].as_deref(),
            switch_dist: maps.spec.switch_dists[a.slot as usize].as_deref(),
            switch_target: maps.spec.switch_targets[a.slot as usize],
            switch_is_victory: maps.spec.switch_is_victory[a.slot as usize],
            special_runner_mask: maps.spec.special_runner_mask,
            direct_sprint: !flank_escape,
            support_safe: matches!(schedule.mode_at(0), PlayoutMode::SupportPhalanx | PlayoutMode::SupportBreach),
            specialist_mode: spec_mode_0,
            spare_sandbag: safe_farm_mode || schedule.has_farm_phase(),
            sb_backup_confuse_mask: 0,
            escort_center: maps.escort_center,
            vip_pos: maps.vip_pos,
            vip_hp_ratio: maps.vip_hp_ratio,
            vip_front_dist: maps.vip_front_dist,
            bait_slot: NONE,
            focus_slot: {
                let df = inp.directive.first_alive_focus(&root.sim);
                if df != NONE { df } else { maps.focus_slot }
            },
            vip_threateners: &maps.role_plan.vip_pursuers,
            role_plan: &maps.role_plan,
            sim_turn_offset: 0,
        };
        let is_v = ctx.is_vip(a.slot);
        let k_lim = if is_v { 11 } else { 7 };
        let raw = generate_unit_candidates(inp, &root.sim, ctx, &maps.tm, style, a.slot, &uctx, &mut grid_buf, k_lim);
        let mut acts: Vec<DirectAction> = raw.into_iter().map(|c| c.action).collect();
        if enrich_cross_style {
            let alt_style = if is_v {
                if style == PolicyStyle::RegroupHeal { PolicyStyle::Phalanx } else { PolicyStyle::RegroupHeal }
            } else if style == PolicyStyle::Assault {
                PolicyStyle::Phalanx
            } else {
                PolicyStyle::Assault
            };
            let alt = generate_unit_candidates(inp, &root.sim, ctx, &maps.tm, alt_style, a.slot, &uctx, &mut grid_buf, 3);
            for c in alt {
                if acts.len() < k_lim + 2 && !acts.contains(&c.action) {
                    acts.push(c.action);
                }
            }
        }
        if !acts.contains(a) {
            acts.push(*a);
        }
        unit_cands.push((a.slot, acts));
    }

    unit_cands.sort_by_key(|(s, _)| {
        let vip = ctx.is_vip(*s);
        let cls = root.sim.officer_of(*s).cls;
        if vip { 0u8 } else if cls == CLASS_BAND || cls == CLASS_SUPPLY { 2u8 } else { 1u8 }
    });

    let eval_plan_depth = |plan: &[DirectAction], depth: usize, sc_buf: &mut AiScratch, ws: &mut PlayoutWorkspace, sims_run: &mut u32| -> f64 {
        let mut sum = 0.0f64;
        let mut worst = f64::INFINITY;
        for &sd in seeds {
            let sc = if depth <= 1 {
                let node = step_full_turn(root, plan, inp, ctx, sc_buf, sd);
                *sims_run += 1;
                eval_leaf(&node, inp, ctx, escape_committed, safe_farm_mode, boss_rush)
            } else if safe_farm_mode {
                eval_plan_lookahead(root, plan, style, inp, ctx, escape_committed, flank_escape, true, boss_rush, depth, sd, sc_buf, sims_run).0
            } else {
                let (_, leaf) = run_scheduled_playout_with_state(root, Some(plan), inp, ctx, schedule, depth, sd, sc_buf, ws, sims_run);
                eval_leaf(&leaf, inp, ctx, escape_committed, safe_farm_mode, boss_rush)
            };
            sum += sc;
            if sc < worst {
                worst = sc;
            }
        }
        let mean = sum / (seeds.len().max(1) as f64);
        mean * 0.65 + worst * 0.35
    };

    let unit_ca_depth = if ctx.rem_turns >= 2 { 2usize } else { 1usize };
    let vip_ca_depth = if ctx.rem_turns >= 3 { 3usize } else { unit_ca_depth };

    let mut best_plan = init_plan.to_vec();
    let mut best_score = eval_plan_depth(&best_plan, unit_ca_depth, sc_buf, ws, sims_run);

    for _round in 0..rounds {
        let mut improved_any = false;
        for (slot, cands) in &unit_cands {
            let Some(pos) = best_plan.iter().position(|a| a.slot == *slot) else {
                continue;
            };
            let is_dir_duelist = inp.directive.active
                && inp.directive.win_method == 2
                && *slot == inp.directive.duel_actor_slot;
            let eval_d = if ctx.is_vip(*slot) || is_dir_duelist { vip_ca_depth } else { unit_ca_depth };
            let baseline = if eval_d != unit_ca_depth {
                eval_plan_depth(&best_plan, eval_d, sc_buf, ws, sims_run)
            } else {
                best_score
            };
            let orig = best_plan[pos];
            let mut local_best_plan: Option<Vec<DirectAction>> = None;
            let mut local_best_sc = baseline;

            for &cand in cands {
                if cand == orig {
                    continue;
                }
                let mut trial = best_plan.clone();
                trial[pos] = cand;
                let Some(ordered) = resolve_execution_order(st, &root.sim, &trial) else {
                    continue;
                };
                let sc = eval_plan_depth(&ordered, eval_d, sc_buf, ws, sims_run);
                if sc > local_best_sc + 180.0 {
                    local_best_sc = sc;
                    local_best_plan = Some(ordered);
                }
            }
            if let Some(p) = local_best_plan {
                best_plan = p;
                best_score = if eval_d != unit_ca_depth {
                    eval_plan_depth(&best_plan, unit_ca_depth, sc_buf, ws, sims_run)
                } else {
                    local_best_sc
                };
                improved_any = true;
            }
        }
        if !improved_any {
            break;
        }
    }

    // Emergency 2-Unit Joint Rescue inside CA if VIP still dies on Turn 1..3
    let mut rescue_score = if best_score < -5_000_000.0 {
        best_score
    } else if vip_ca_depth > unit_ca_depth {
        eval_plan_depth(&best_plan, vip_ca_depth, sc_buf, ws, sims_run)
    } else {
        best_score
    };
    let rescue_d = if best_score < -5_000_000.0 { unit_ca_depth } else { vip_ca_depth };
    if rescue_score < -5_000_000.0 && ctx.leader_slot != NONE {
        if let Some(vip_pos_idx) = best_plan.iter().position(|a| a.slot == ctx.leader_slot) {
            if let Some((_, vip_cands)) = unit_cands.iter().find(|(s, _)| *s == ctx.leader_slot) {
                'rescue: for &v_cand in vip_cands.iter().take(6) {
                    for (helper_slot, h_cands) in &unit_cands {
                        if *helper_slot == ctx.leader_slot {
                            continue;
                        }
                        let Some(h_pos) = best_plan.iter().position(|a| a.slot == *helper_slot) else {
                            continue;
                        };
                        for &h_cand in h_cands.iter().take(5) {
                            if h_cand == best_plan[h_pos] {
                                continue;
                            }
                            let mut trial = best_plan.clone();
                            trial[vip_pos_idx] = v_cand;
                            trial[h_pos] = h_cand;
                            let Some(ordered) = resolve_execution_order(st, &root.sim, &trial) else {
                                continue;
                            };
                            let sc = eval_plan_depth(&ordered, rescue_d, sc_buf, ws, sims_run);
                            if sc > rescue_score + 100.0 {
                                best_plan = ordered;
                                rescue_score = sc;
                                if rescue_score > -1_000_000.0 {
                                    break 'rescue;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    best_plan
}

/// Candidate entry competing in the Unified Single-Objective Multi-Phase Search Pool.
#[derive(Clone)]
struct PoolCand {
    style: PolicyStyle,
    flank_esc: bool,
    schedule: PlayoutSchedule,
    plan: Vec<DirectAction>,
    stats: PlayoutStats,
    mc_sc: f64,
    v_dead: u32,
    min_vhp: f32,
    exp_g: i32,
    score: f64,
}

/// Main Rust/WASM Unified Planner Entry Point.
pub fn plan_direct_turn(inp: &PlannerInput) -> PlannerOutput {
    let st = &inp.st;
    let mut sc_buf = AiScratch::new(st.width * st.height);
    let ctx = build_battle_ctx(inp);
    let mut sims_run = 0u32;

    if ctx.actable_ours_count == 0 {
        return PlannerOutput {
            actions: Vec::new(),
            phase: PhaseKind::Combat,
            macro_dir: MacroDirective::Combat,
            style: PolicyStyle::Phalanx,
            sandbag_slot: ctx.sandbag_slot,
            expected_exp: 0,
            win_rate_pct: 50,
            sims_run: 0,
        };
    }

    if ctx.init_enemy_count == 0 {
        let style = if inp.preferred_victory == 1 && ctx.escape_reachable {
            PolicyStyle::Escape
        } else {
            PolicyStyle::Assault
        };
        let actions = generate_seed_plan(inp, &inp.sim, &ctx, style, &mut sc_buf);
        return PlannerOutput {
            actions,
            phase: if style == PolicyStyle::Escape { PhaseKind::Escape } else { PhaseKind::Combat },
            macro_dir: MacroDirective::Combat,
            style,
            sandbag_slot: NONE,
            expected_exp: 0,
            win_rate_pct: 99,
            sims_run: 0,
        };
    }

    let root = RolloutState::from_root(inp.sim.clone(), &ctx);
    let mut ws = PlayoutWorkspace::new(st.width * st.height);
    let full_horizon = (ctx.rem_turns as usize).clamp(1, 50);

    let t = inp.turn as u32;
    let seeds_7 = [
        98765u32.wrapping_add(t * 31),
        424242u32.wrapping_add(t * 131),
        77777u32.wrapping_add(t * 59),
        314159u32.wrapping_add(t * 89),
        271828u32.wrapping_add(t * 173),
        161803u32.wrapping_add(t * 47),
        577215u32.wrapping_add(t * 107),
    ];
    let seeds_11 = [
        seeds_7[0], seeds_7[1], seeds_7[2], seeds_7[3], seeds_7[4], seeds_7[5], seeds_7[6],
        867530u32.wrapping_add(t * 71),
        919191u32.wrapping_add(t * 193),
        135791u32.wrapping_add(t * 23),
        246802u32.wrapping_add(t * 41),
    ];
    let verify_turns = 2usize.min(full_horizon);

    // =========================================================================
    // PASS 1: Build ONE Unified Pool of ALL Strategic Archetypes (ZERO Stage 0 hard-lock!)
    // =========================================================================
    let has_special_duel = inp.duels.iter().any(|d| {
        (d.ends_battle || d.is_map_unlock || d.is_defect)
            && inp.sim.units[d.ally_slot as usize].status == status::FIELD
            && inp.sim.units[d.enemy_slot as usize].status == status::FIELD
    });
    let has_survive_or_npc = inp.survive_victory_turn > 0 || !inp.npc_exits.is_empty();

    let mut specs: Vec<(PolicyStyle, bool, PlayoutSchedule)> = Vec::with_capacity(16);
    if inp.preferred_victory == 1 && ctx.escape_reachable && !inp.escape_coords.is_empty() {
        specs.push((PolicyStyle::Escape, true, PlayoutSchedule::single(PlayoutMode::EscapeFlank)));
        specs.push((PolicyStyle::Escape, false, PlayoutSchedule::single(PlayoutMode::EscapeDirect)));
        if inp.turn < 2 && full_horizon >= 5 {
            specs.push((PolicyStyle::RegroupHeal, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, 1, PlayoutMode::EscapeFlank)));
            specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Combat, 1, PlayoutMode::EscapeFlank)));
        }
    } else {
        specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::single(PlayoutMode::Phalanx)));
        specs.push((PolicyStyle::Assault, true, PlayoutSchedule::single(PlayoutMode::Combat)));
        // Always include true orthogonal Stand-and-Kill / SiegeBreach (breaks both charging-wave corner-flee & ambush-blocked sieges!)
        specs.push((PolicyStyle::Assault, false, PlayoutSchedule::single(PlayoutMode::SiegeBreach)));
        specs.push((PolicyStyle::BaitSafe, true, PlayoutSchedule::single(PlayoutMode::Defense)));
        if ctx.rem_turns > 2 || ctx.vip_hp_ratio < 0.45 {
            specs.push((PolicyStyle::RegroupHeal, true, PlayoutSchedule::single(PlayoutMode::Defense)));
        }
        if ctx.boss_slot != NONE && !inp.rout_victory_only {
            specs.push((PolicyStyle::BossStrike, false, PlayoutSchedule::single(PlayoutMode::BossRush)));
        }
        if !ctx.choke_coords.is_empty()
            && (inp.turn as usize) < 12
            && ctx.rem_turns > ctx.finish_buffer + 9
            && (ctx.nearby_charging_enemies >= 2 || ctx.nearby_enemies >= 3)
        {
            specs.push((PolicyStyle::ChokeHold, true, PlayoutSchedule::single(PlayoutMode::ChokeHold)));
        }
        if ctx.split_army {
            specs.push((PolicyStyle::RegroupVip, true, PlayoutSchedule::single(PlayoutMode::Regroup)));
        }
        if has_special_duel || ctx.all_switch_mask != 0 {
            specs.push((PolicyStyle::SpecialWin, false, PlayoutSchedule::single(PlayoutMode::SpecialWinDirect)));
            specs.push((PolicyStyle::SpecialWin, true, PlayoutSchedule::single(PlayoutMode::SpecialWin)));
        }
        if has_survive_or_npc {
            specs.push((PolicyStyle::SurviveHold, true, PlayoutSchedule::single(PlayoutMode::SurviveHold)));
        }
        let dir_farm_active = inp.directive.active
            && inp.directive.phase == 2
            && inp.directive.focus_mask == 0
            && !inp.directive.is_closeout(inp.turn.saturating_add(1));
        if ctx.safe_farm_allowed || dir_farm_active {
            let non_sb_alive = (PLAYER_SLOTS..UNIT_SLOTS).any(|s| {
                if inp.sim.units[s].status != status::FIELD {
                    return false;
                }
                let su8 = s as u8;
                let is_pb = !inp.rout_victory_only && su8 == ctx.boss_slot;
                su8 != ctx.sandbag_slot && !is_pb
            });
            let farm_foe_cap = (ctx.tracked_ours.len() + 5).max(8).min(12);
            if dir_farm_active || !non_sb_alive || (ctx.init_enemy_count <= farm_foe_cap && ctx.nearby_charging_enemies <= 6) {
                specs.push((PolicyStyle::SafeFarm, true, PlayoutSchedule::single(PlayoutMode::SafeFarm)));
            }
            if non_sb_alive
                && !inp.rout_victory_only
                && ctx.boss_slot != NONE
                && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD
                && ctx.tracked_ours.iter().any(|&os| {
                    inp.sim.units[os as usize].status == status::FIELD
                        && manhattan(
                            inp.sim.units[os as usize].x as usize,
                            inp.sim.units[os as usize].y as usize,
                            inp.sim.units[ctx.boss_slot as usize].x as usize,
                            inp.sim.units[ctx.boss_slot as usize].y as usize,
                        ) <= 7
                })
            {
                specs.push((PolicyStyle::SafeFarm, false, PlayoutSchedule::single(PlayoutMode::BossProxFarm)));
            }
        }
        if !ctx.all_rec_coords.is_empty()
            && ((!ctx.has_band_unit && !ctx.has_area_heal) || dir_farm_active)
            && full_horizon >= 8
            && inp.survive_victory_turn == 0
            && !ctx.has_victory_switches
        {
            specs.push((PolicyStyle::SafeFarm, true, PlayoutSchedule::single(PlayoutMode::RecShuttleFarm)));
        }
        if ctx.escape_reachable && !inp.escape_coords.is_empty() {
            specs.push((PolicyStyle::Escape, true, PlayoutSchedule::single(PlayoutMode::EscapeFlank)));
            specs.push((PolicyStyle::Escape, false, PlayoutSchedule::single(PlayoutMode::EscapeDirect)));
            if inp.exit_bonus_exp > inp.combat_bonus_exp && inp.preferred_victory != 1 && full_horizon >= 6 {
                specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::single(PlayoutMode::ExitHoldFarm)));
            }
            if inp.turn < 2 && full_horizon >= 5 {
                let sw_d = 2usize.saturating_sub(inp.turn as usize).max(1);
                let sw_c = 3usize.saturating_sub(inp.turn as usize).max(1);
                specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, sw_d, PlayoutMode::EscapeFlank)));
                specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, sw_c, PlayoutMode::EscapeDirect)));
            }
        }
    }

    let (exit_hold_root_approach, exit_hold_root_release) = {
        let er_slot = ctx.exit_runner_slot(inp, &inp.sim);
        let mut er_d_exit = 20u16;
        let mut er_mp = 4u16;
        let mut any_in_pocket = false;
        if let Some(em) = ctx.escape_map.as_deref() {
            if inp.any_ally_exit {
                for &os in &ctx.tracked_ours {
                    if inp.sim.units[os as usize].status == status::FIELD && ctx.can_trigger_exit(inp, os) {
                        let ou = &inp.sim.units[os as usize];
                        let oo = inp.sim.officer_of(os);
                        let d = em[ou.y as usize * st.width + ou.x as usize];
                        let mp = (crate::engine::rules::move_points(oo, &st.items) as u16).max(2);
                        if d < er_d_exit {
                            er_d_exit = d;
                            er_mp = mp;
                        }
                        if d <= mp.saturating_add(2) {
                            any_in_pocket = true;
                        }
                    }
                }
            } else if er_slot != NONE && inp.sim.units[er_slot as usize].status == status::FIELD {
                let eru = &inp.sim.units[er_slot as usize];
                let ero = inp.sim.officer_of(er_slot);
                er_d_exit = em[eru.y as usize * st.width + eru.x as usize];
                er_mp = (crate::engine::rules::move_points(ero, &st.items) as u16).max(2);
                any_in_pocket = er_d_exit <= er_mp;
            }
        }
        let escorts_near_exit = if er_slot != NONE && inp.sim.units[er_slot as usize].status == status::FIELD {
            let eru = &inp.sim.units[er_slot as usize];
            ctx.tracked_ours
                .iter()
                .filter(|&&os| {
                    if os == er_slot || inp.sim.units[os as usize].status != status::FIELD {
                        return false;
                    }
                    let ou = &inp.sim.units[os as usize];
                    let oo = inp.sim.officer_of(os);
                    let hp_ok = (oo.hp as u32) * 100 >= (crate::engine::rules::max_hp(oo).max(1) as u32) * 45;
                    let near_er = manhattan(ou.x as usize, ou.y as usize, eru.x as usize, eru.y as usize) <= 6;
                    let near_ex = inp.escape_coords.iter().any(|&(ex, ey)| {
                        manhattan(ou.x as usize, ou.y as usize, ex as usize, ey as usize) <= 7
                    });
                    hp_ok && (near_er || near_ex)
                })
                .count()
        } else {
            0
        };
        let mut exit_foes_near = 0usize;
        let mut foe_reaches_exit = false;
        let mut root_charging_foes = 0usize;
        for es in PLAYER_SLOTS..UNIT_SLOTS {
            let eu = &inp.sim.units[es];
            if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
                continue;
            }
            if eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT {
                root_charging_foes += 1;
            }
            let eo = inp.sim.officer_of(es as u8);
            if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY {
                continue;
            }
            let emp = if eu.mode == ai_mode::HOLD { 0 } else { crate::engine::rules::move_points(eo, &st.items) as usize };
            let d_ex = inp
                .escape_coords
                .iter()
                .map(|&(ex, ey)| manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize))
                .min()
                .unwrap_or(99);
            if emp > 0 && d_ex <= emp {
                foe_reaches_exit = true;
            }
            if emp > 0 && d_ex <= 5 {
                exit_foes_near += 1;
            }
        }
        let item_backed_hold = ctx.total_team_hp_items > 0;
        let early_non_band = !ctx.has_band_unit && !ctx.has_area_heal;
        let strong_item_escort = item_backed_hold && ctx.tracked_ours.len() >= 4 && escorts_near_exit >= 2 && ctx.vip_hp_ratio >= 0.65;
        let clean_mopup_hold = early_non_band && ctx.tracked_ours.len() >= 3 && ctx.init_enemy_count <= 2 && escorts_near_exit >= 1 && ctx.vip_hp_ratio >= 0.65;
        let safe_uncontested_hold = early_non_band
            && ctx.tracked_ours.len() >= 4
            && escorts_near_exit >= 2
            && ctx.vip_hp_ratio >= 0.72
            && ctx.init_enemy_count <= 6
            && exit_foes_near <= 1
            && !foe_reaches_exit;
        let early_dominant_hold = early_non_band
            && ctx.tracked_ours.len() >= 3
            && escorts_near_exit >= 2
            && ctx.vip_hp_ratio >= 0.70
            && (ctx.init_enemy_count <= ctx.tracked_ours.len() || (root_charging_foes <= 1 && ctx.init_enemy_count <= 6));
        let exit_contested = if clean_mopup_hold || early_dominant_hold {
            false
        } else if strong_item_escort {
            exit_foes_near >= 4 || (foe_reaches_exit && exit_foes_near >= 3)
        } else {
            exit_foes_near >= 2
                || (foe_reaches_exit && (!item_backed_hold || ctx.tracked_ours.len() <= 2 || escorts_near_exit == 0))
        };
        let eta = if er_d_exit < 0xffff {
            ((er_d_exit as i32) + (er_mp as i32) - 1) / (er_mp as i32) + 1
        } else {
            12
        };
        let release_buf = (eta + 2).clamp(3, 18);
        let foe_cap_exceeded = if strong_item_escort || safe_uncontested_hold || early_dominant_hold {
            ctx.init_enemy_count >= 7
        } else {
            ctx.init_enemy_count >= 4 && (!item_backed_hold || escorts_near_exit < 2)
        };
        let approach = !any_in_pocket;
        let release = ctx.rem_turns <= release_buf
            || ctx.vip_hp_ratio < 0.58
            || exit_contested
            || (ctx.tracked_ours.len() <= 2 && ctx.init_enemy_count >= 3)
            || foe_cap_exceeded;
        (approach, release)
    };
    let exit_hold_root_esc = exit_hold_root_approach || exit_hold_root_release;
    let exit_hold_root_style = if exit_hold_root_esc { PolicyStyle::Escape } else { PolicyStyle::Phalanx };

    let mut pool: Vec<PoolCand> = Vec::with_capacity(specs.len() + 10);
    for (raw_style, flank_esc, schedule) in specs {
        let style = if schedule.m1 == PlayoutMode::ExitHoldFarm {
            exit_hold_root_style
        } else {
            raw_style
        };
        let plan = if schedule.m1 == PlayoutMode::RecShuttleFarm {
            generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 12, 0, true)
        } else if schedule.m1 == PlayoutMode::ExitHoldFarm {
            if exit_hold_root_esc {
                generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true)
            } else {
                generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 13, 0, true)
            }
        } else {
            generate_seed_plan_with_escape(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc)
        };
        if plan.is_empty() {
            continue;
        }
        if pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
            continue;
        }
        let is_esc = schedule.is_escape_final() || style == PolicyStyle::Escape;
        let is_farm = style == PolicyStyle::SafeFarm && !is_esc;
        let is_br = style == PolicyStyle::BossStrike;
        let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
            &root,
            &plan,
            style,
            inp,
            &ctx,
            is_esc,
            flank_esc,
            is_farm,
            is_br,
            verify_turns,
            &seeds_7[..2],
            &mut sc_buf,
            &mut sims_run,
        );
        let mut stats = PlayoutStats::new();
        for &sd in &seeds_7[..2] {
            let r = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
            stats.add(&r, full_horizon);
        }
        pool.push(PoolCand {
            style,
            flank_esc,
            schedule,
            plan,
            stats,
            mc_sc,
            v_dead,
            min_vhp,
            exp_g,
            score: f64::NEG_INFINITY,
        });
    }

    // Cross-Turn Plan Persistence (eliminates Plan Amnesia on Escape corridors, Hard Combat Beam, & multi-turn Farm!):
    // If Turn T-1 discovered a winning multi-turn schedule, shift it forward by 1 turn and evaluate honestly on Turn T.
    let battle_key = BattleKey {
        map_id: inp.map_id,
        width: st.width as u8,
        height: st.height as u8,
        turn_limit: inp.turn_limit,
        leader_slot: ctx.leader_slot,
    };
    let cache_slot = usize::from(inp.directive.active);
    if inp.turn > 0 {
        let prev_sched = PREV_PLAN_CACHE.with(|cell| {
            cell.borrow()[cache_slot].and_then(|c| {
                if c.key == battle_key && inp.turn == c.turn.saturating_add(1) {
                    Some(c.schedule.advance_one_turn())
                } else {
                    None
                }
            })
        });
        if let Some(sched) = prev_sched {
            let m0 = sched.mode_at(0);
            let (p_style, p_flank, p_side) = if m0 == PlayoutMode::ExitHoldFarm && exit_hold_root_release {
                (PolicyStyle::Escape, true, 0i8)
            } else {
                playout_mode_dispatch(m0)
            };
            let p_spare = sched.has_farm_phase() && m0 != PlayoutMode::TacticBurn && !(m0 == PlayoutMode::ExitHoldFarm && exit_hold_root_release);
            let mut p_plan = generate_seed_plan_full(inp, &inp.sim, &ctx, p_style, &mut sc_buf, p_flank, p_side, 0, p_spare);
            if !p_plan.is_empty() && sched.seq_len > 0 && sched.seq_offset == 0 {
                let (raw_ovx, ovy) = sched.vip_ov[0];
                if raw_ovx != 0xff && ovy != 0xff {
                    let ov_slot = if p_style == PolicyStyle::Escape {
                        ctx.exit_runner_slot(inp, &inp.sim)
                    } else if p_style == PolicyStyle::SpecialWin {
                        ctx.special_runner_slot(inp, &inp.sim, 0)
                    } else {
                        ctx.leader_slot
                    };
                    if ov_slot != NONE && inp.sim.units[ov_slot as usize].status == status::FIELD {
                        let want_heal = (raw_ovx & 0x80) != 0;
                        let ovx = raw_ovx & 0x7f;
                        if let Some(v_idx) = p_plan.iter().position(|a| a.slot == ov_slot) {
                            let occ = p_plan.iter().enumerate().any(|(i, a)| i != v_idx && a.dest_x == ovx && a.dest_y == ovy);
                            if !occ {
                                let tiles = crate::planner::candidates::reachable_tiles(st, &inp.sim, ov_slot, &mut ws.grid_buf);
                                if tiles.iter().any(|&(tx, ty)| tx as u8 == ovx && ty as u8 == ovy) {
                                    let mut heal_tid: Option<u8> = None;
                                    if want_heal {
                                        let vu = &inp.sim.units[ov_slot as usize];
                                        let vo = inp.sim.officer_of(ov_slot);
                                        if vo.hp < crate::engine::rules::max_hp(vo) {
                                            let mut cbuf = [0u8; TACTIC_COUNT];
                                            let clen = crate::engine::rules::castable_tactics_into(vo, vu.mp, &st.learn, &mut cbuf);
                                            heal_tid = cbuf[..clen].iter().copied().filter(|&t| (24..=29).contains(&t)).max();
                                        }
                                    }
                                    p_plan[v_idx] = if let Some(tid) = heal_tid {
                                        DirectAction { slot: ov_slot, dest_x: ovx, dest_y: ovy, kind: DirectKind::Tactic, id: tid, target: ov_slot }
                                    } else {
                                        DirectAction { slot: ov_slot, dest_x: ovx, dest_y: ovy, kind: DirectKind::Wait, id: 0, target: NONE }
                                    };
                                }
                            }
                        }
                    }
                }
            }
            if !p_plan.is_empty() && !pool.iter().any(|c| c.plan == p_plan && c.schedule == sched) {
                let mut stats = PlayoutStats::new();
                for &sd in &seeds_7[..2] {
                    let r = run_scheduled_playout(&root, Some(&p_plan), inp, &ctx, sched, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                    stats.add(&r, full_horizon);
                }
                if stats.wins > 0 && stats.vip_dead == 0 {
                    let is_esc = sched.is_escape_final() || p_style == PolicyStyle::Escape;
                    let is_farm = p_style == PolicyStyle::SafeFarm && !is_esc;
                    let is_br = p_style == PolicyStyle::BossStrike;
                    let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                        &root, &p_plan, p_style, inp, &ctx, is_esc, p_flank, is_farm, is_br,
                        verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                    );
                    if v_dead == 0 {
                        pool.push(PoolCand {
                            style: p_style,
                            flank_esc: p_flank,
                            schedule: sched,
                            plan: p_plan,
                            stats,
                            mc_sc,
                            v_dead,
                            min_vhp,
                            exp_g,
                            score: f64::NEG_INFINITY,
                        });
                    }
                }
            }
        }
    }

    // Helper: reuse Turn-1 plan from pool whenever (style, flank_esc) was already generated.
    let get_or_gen_plan = |pool: &[PoolCand], style: PolicyStyle, flank_esc: bool, sc_buf: &mut AiScratch| -> Vec<DirectAction> {
        if let Some(existing) = pool.iter().find(|c| c.style == style && c.flank_esc == flank_esc) {
            existing.plan.clone()
        } else {
            generate_seed_plan_with_escape(inp, &inp.sim, &ctx, style, sc_buf, flank_esc)
        }
    };

    // =========================================================================
    // PASS 1B: Failure-Guided 3-Phase RHEA Macro Search (breaks 0%-win local maxima!)
    // When NO single-mode schedule wins 2/2, diagnose WHY single modes failed (early VIP death vs
    // timeout vs escape cork vs locked gate/ambush) and screen targeted 2/3-phase macro genomes on
    // Seed 0 -> verify top breakthroughs on Seed 1 -> locally mutate timing `t1 ± 2` on partial wins!
    // =========================================================================
    let has_fragile_sup = ctx.tracked_ours.iter().any(|&s| {
        let cls = inp.sim.officer_of(s).cls;
        cls == CLASS_BAND || cls == CLASS_SUPPLY || cls == CLASS_SORCERER
    });
    let max_single_wins = pool.iter().map(|c| c.stats.wins).max().unwrap_or(0);
    if max_single_wins < 2 && full_horizon >= 5 && !pool.is_empty() {
        let mut rhea_specs: Vec<(PolicyStyle, bool, PlayoutSchedule)> = Vec::with_capacity(24);
        let esc_dead_turn = pool
            .iter()
            .filter(|c| c.style == PolicyStyle::Escape && c.stats.vip_dead > 0)
            .map(|c| (c.stats.vip_alive_turns_sum / c.stats.seeds_run.max(1)) as usize)
            .max()
            .unwrap_or(0);

        if ctx.escape_reachable && !inp.escape_coords.is_empty() {
            // Orthogonal geometric Left/Right half-plane flanks (explores North highway vs South detour map-agnostically!)
            rhea_specs.push((PolicyStyle::Escape, false, PlayoutSchedule::single(PlayoutMode::EscapeLeft)));
            rhea_specs.push((PolicyStyle::Escape, false, PlayoutSchedule::single(PlayoutMode::EscapeRight)));
            if full_horizon >= 6 {
                rhea_specs.push((PolicyStyle::Escape, false, PlayoutSchedule::two_phase(PlayoutMode::EscapeDirect, 3, PlayoutMode::EscapeFlank)));
                rhea_specs.push((PolicyStyle::Escape, false, PlayoutSchedule::two_phase(PlayoutMode::EscapeDirect, 5, PlayoutMode::EscapeFlank)));
                rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 2, PlayoutMode::EscapeLeft)));
                rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 2, PlayoutMode::EscapeRight)));
                rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 2, PlayoutMode::EscapeLeft)));
                rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 2, PlayoutMode::EscapeRight)));
            }
            // Fight/Hold -> Escape (handles 1-turn vanguard clear on #40 맥 AND 3..6T path clear on #5 계교 / #12 하비!)
            for &t1 in &[1usize, 3, 6] {
                if t1 + 3 < full_horizon {
                    rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, t1, PlayoutMode::EscapeDirect)));
                    rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, t1, PlayoutMode::EscapeFlank)));
                    rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, t1, PlayoutMode::EscapeDirect)));
                    rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, t1, PlayoutMode::EscapeFlank)));
                    rhea_specs.push((PolicyStyle::BaitSafe, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, t1, PlayoutMode::EscapeDirect)));
                }
            }
            if !ctx.choke_coords.is_empty() && full_horizon >= 8 {
                rhea_specs.push((PolicyStyle::ChokeHold, true, PlayoutSchedule::two_phase(PlayoutMode::ChokeHold, 5, PlayoutMode::EscapeDirect)));
            }
            // 3-Phase Escape -> Punch Exit Cork -> Escape!
            if esc_dead_turn >= 3 && esc_dead_turn + 2 < full_horizon {
                let punch_t = esc_dead_turn.saturating_sub(2).max(1);
                rhea_specs.push((PolicyStyle::Escape, false, PlayoutSchedule::three_phase(PlayoutMode::EscapeDirect, punch_t, PlayoutMode::SiegeBreach, punch_t + 3, PlayoutMode::EscapeDirect)));
                rhea_specs.push((PolicyStyle::Escape, true, PlayoutSchedule::three_phase(PlayoutMode::EscapeFlank, punch_t, PlayoutMode::SiegeBreach, punch_t + 3, PlayoutMode::EscapeFlank)));
            }
        }
        // Combat / Siege / Special 2- and 3-phase genomes
        if !ctx.choke_coords.is_empty() && (ctx.nearby_charging_enemies >= 2 || ctx.nearby_enemies >= 3) {
            rhea_specs.push((PolicyStyle::ChokeHold, true, PlayoutSchedule::two_phase(PlayoutMode::ChokeHold, 4, PlayoutMode::SiegeBreach)));
            rhea_specs.push((PolicyStyle::ChokeHold, true, PlayoutSchedule::two_phase(PlayoutMode::ChokeHold, 7, PlayoutMode::Phalanx)));
        }
        let squad_wounded_for_heal = ctx.vip_hp_ratio < 0.88 || ctx.avg_squad_hp_ratio < 0.85;
        if ctx.nearby_charging_enemies >= 2 || ctx.nearby_enemies >= 3 {
            rhea_specs.push((PolicyStyle::BaitSafe, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, 4, PlayoutMode::SiegeBreach)));
            if squad_wounded_for_heal {
                rhea_specs.push((PolicyStyle::RegroupHeal, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, 2, PlayoutMode::SiegeBreach)));
            }
        }
        if full_horizon >= 10 {
            // 3-Phase Hit-Heal-Breach (0-item recovery shuttle mid-fight then finish!)
            rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::three_phase(PlayoutMode::SiegeBreach, 3, PlayoutMode::Defense, 5, PlayoutMode::SiegeBreach)));
            rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::three_phase(PlayoutMode::Phalanx, 5, PlayoutMode::Defense, 7, PlayoutMode::SiegeBreach)));
        }
        if ctx.boss_slot != NONE && !inp.rout_victory_only {
            rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 7, PlayoutMode::BossRush)));
            rhea_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 6, PlayoutMode::BossRush)));
            if squad_wounded_for_heal {
                rhea_specs.push((PolicyStyle::RegroupHeal, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, 2, PlayoutMode::BossRush)));
            }
        }
        if has_special_duel || ctx.all_switch_mask != 0 {
            rhea_specs.push((PolicyStyle::BaitSafe, true, PlayoutSchedule::two_phase(PlayoutMode::Defense, 3, PlayoutMode::SpecialWinDirect)));
            rhea_specs.push((PolicyStyle::Assault, false, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 5, PlayoutMode::SpecialWinDirect)));
            rhea_specs.push((PolicyStyle::SpecialWin, false, PlayoutSchedule::two_phase(PlayoutMode::SpecialWinDirect, 8, PlayoutMode::SiegeBreach)));
            rhea_specs.push((PolicyStyle::SpecialWin, true, PlayoutSchedule::two_phase(PlayoutMode::SpecialWin, 10, PlayoutMode::SiegeBreach)));
        }

        // Fast Seed-0 screening across all targeted 2/3-phase genomes!
        struct RheaHit {
            rank: f64,
            style: PolicyStyle,
            flank_esc: bool,
            schedule: PlayoutSchedule,
            plan: Vec<DirectAction>,
            r0: PlayoutResult,
        }
        let mut hits: Vec<RheaHit> = Vec::with_capacity(rhea_specs.len());
        let mut seen_scheds: Vec<(PolicyStyle, bool, PlayoutSchedule)> = Vec::with_capacity(rhea_specs.len());
        for (style, flank_esc, schedule) in rhea_specs {
            if seen_scheds.contains(&(style, flank_esc, schedule)) {
                continue;
            }
            seen_scheds.push((style, flank_esc, schedule));
            let esc_side_t1: i8 = match schedule.m1 {
                PlayoutMode::EscapeLeft | PlayoutMode::PhalanxLeft | PlayoutMode::SpecialWinLeft => -1,
                PlayoutMode::EscapeRight | PlayoutMode::PhalanxRight | PlayoutMode::SpecialWinRight => 1,
                PlayoutMode::SupportPhalanx | PlayoutMode::SupportBreach => 2,
                PlayoutMode::BossRushDirect => 4,
                PlayoutMode::SiegePush => 5,
                PlayoutMode::SafeKite => 6,
                PlayoutMode::FunnelPhalanx => 7,
                _ => 0,
            };
            let plan = if esc_side_t1 != 0 {
                generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, esc_side_t1, 0, false)
            } else {
                get_or_gen_plan(&pool, style, flank_esc, &mut sc_buf)
            };
            if plan.is_empty() || pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                continue;
            }
            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
            let is_esc = schedule.is_escape_final();
            let alive0 = if r0.vip_dead { r0.vip_dead_turn as f64 } else { full_horizon as f64 };
            let dmg0 = (1.0 - r0.enemy_hp_ratio as f64).clamp(0.0, 1.0);
            let esc_bonus = if is_esc && r0.final_escape_dist < 500 && ctx.init_escape_dist < 500 {
                let init_ed = (ctx.init_escape_dist.max(1) as f64).min(500.0);
                (((init_ed - r0.final_escape_dist as f64) / init_ed).clamp(-0.2, 1.0)) * 400_000.0
            } else {
                0.0
            };
            let rank = if r0.won { 2_000_000.0 - (r0.ally_deaths as f64) * 35_000.0 + (if !r0.won_by_early_exit && inp.exit_bonus_exp <= inp.combat_bonus_exp { 180_000.0 } else { 0.0 }) } else { 0.0 }
                + alive0 * 9_000.0
                + dmg0 * 350_000.0
                + esc_bonus
                + if r0.switch_activated { 150_000.0 } else { 0.0 }
                + (r0.weighted_exp as f64) * 15.0;
            hits.push(RheaHit { rank, style, flank_esc, schedule, plan, r0 });
        }
        hits.sort_by(|a, b| b.rank.total_cmp(&a.rank));

        // Verify top 4 screened genomes on Seed 1 + Turn 1-2 safety, and locally mutate timing `t1 ± 2` on partial winners!
        let mut timing_muts: Vec<(PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>)> = Vec::new();
        for h in hits.into_iter().take(4) {
            let is_esc = h.schedule.is_escape_final();
            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                &root,
                &h.plan,
                h.style,
                inp,
                &ctx,
                is_esc,
                h.flank_esc,
                false,
                h.style == PolicyStyle::BossStrike,
                verify_turns,
                &seeds_7[..2],
                &mut sc_buf,
                &mut sims_run,
            );
            let mut stats = PlayoutStats::new();
            stats.add(&h.r0, full_horizon);
            let r1 = run_scheduled_playout(&root, Some(&h.plan), inp, &ctx, h.schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
            stats.add(&r1, full_horizon);
            if stats.wins == 1 && h.schedule.t1 < 90 {
                for delta in [-2isize, 2isize] {
                    let nt1 = (h.schedule.t1 as isize + delta).clamp(1, (full_horizon.saturating_sub(2)).max(1) as isize) as usize;
                    let nt2 = if h.schedule.t2 < 99 {
                        (h.schedule.t2 as isize + delta).clamp((nt1 + 2) as isize, (full_horizon.saturating_sub(1)).max(2) as isize) as usize
                    } else {
                        99
                    };
                    let mut_sched = PlayoutSchedule::three_phase(h.schedule.m1, nt1, h.schedule.m2, nt2, h.schedule.m3);
                    if mut_sched != h.schedule {
                        timing_muts.push((h.style, h.flank_esc, mut_sched, h.plan.clone()));
                    }
                }
            }
            pool.push(PoolCand {
                style: h.style,
                flank_esc: h.flank_esc,
                schedule: h.schedule,
                plan: h.plan,
                stats,
                mc_sc,
                v_dead,
                min_vhp,
                exp_g,
                score: f64::NEG_INFINITY,
            });
        }
        for (style, flank_esc, schedule, plan) in timing_muts.into_iter().take(4) {
            if pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                continue;
            }
            let is_esc = schedule.is_escape_final();
            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                &root, &plan, style, inp, &ctx, is_esc, flank_esc, false, style == PolicyStyle::BossStrike,
                verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
            );
            let mut stats = PlayoutStats::new();
            for &sd in &seeds_7[..2] {
                let r = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                stats.add(&r, full_horizon);
            }
            pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
        }
    }

    // Win-Gated Additive SupportSafe Breakthrough Pool (ZERO eviction of Pass 1A/1B, ZERO 0-win passive stallers!):
    // Runs on non-escape battles with Band/Supply/Sorcerer when Pass 1A+1B lack a clean low-casualty 2/2 winner,
    // and promotes SupportPhalanx/SupportBreach ONLY when Seed-0 playout ACTUALLY WINS
    // (and if Pass 1A+1B already had a bloody 2/2 win, ONLY if it wins with STRICTLY fewer deaths!).
    let boss_guards_exit_pre = ctx.boss_slot != NONE
        && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD
        && inp.escape_coords.iter().any(|&(ex, ey)| {
            manhattan(
                inp.sim.units[ctx.boss_slot as usize].x as usize,
                inp.sim.units[ctx.boss_slot as usize].y as usize,
                ex as usize,
                ey as usize,
            ) == 0
        });
    let is_esc_map_pre = ctx.escape_reachable && !inp.escape_coords.is_empty() && !boss_guards_exit_pre;
    let has_2of2_pre_sup = pool.iter().any(|c| c.stats.seeds_run >= 2 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0);
    let min_2of2_deaths = pool
        .iter()
        .filter(|c| c.stats.seeds_run >= 2 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0)
        .map(|c| c.stats.ally_deaths)
        .min()
        .unwrap_or(u32::MAX);
    if has_fragile_sup && (!has_2of2_pre_sup || min_2of2_deaths >= 5) && !is_esc_map_pre && full_horizon >= 5 {
        let mut sup_specs: Vec<(PolicyStyle, bool, PlayoutSchedule)> = vec![
            (PolicyStyle::Phalanx, true, PlayoutSchedule::single(PlayoutMode::SupportPhalanx)),
            (PolicyStyle::Assault, false, PlayoutSchedule::single(PlayoutMode::SupportBreach)),
        ];
        if full_horizon >= 8 {
            sup_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::SupportPhalanx, 5, PlayoutMode::SupportBreach)));
            sup_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::two_phase(PlayoutMode::SupportPhalanx, 5, PlayoutMode::SiegeBreach)));
        }
        let mut sup_ph_plan: Option<Vec<DirectAction>> = None;
        let mut sup_br_plan: Option<Vec<DirectAction>> = None;
        let mut sup_wins: Vec<(f64, PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>, PlayoutResult)> = Vec::new();
        for (style, flank_esc, schedule) in sup_specs {
            let plan = if style == PolicyStyle::Phalanx {
                sup_ph_plan.get_or_insert_with(|| generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, 2, 0, false)).clone()
            } else {
                sup_br_plan.get_or_insert_with(|| generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, 2, 0, false)).clone()
            };
            if plan.is_empty() || pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                continue;
            }
            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
            if r0.won && (!has_2of2_pre_sup || (r0.ally_deaths * 2) < min_2of2_deaths) {
                let rank = 2_000_000.0 - (r0.ally_deaths as f64) * 35_000.0 - (r0.turns_played as f64) * 1_600.0 + (r0.weighted_exp as f64) * 15.0;
                sup_wins.push((rank, style, flank_esc, schedule, plan, r0));
            }
        }
        sup_wins.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, style, flank_esc, schedule, plan, r0) in sup_wins.into_iter().take(2) {
            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                &root, &plan, style, inp, &ctx, false, flank_esc, false, false,
                verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
            );
            let mut stats = PlayoutStats::new();
            stats.add(&r0, full_horizon);
            let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
            stats.add(&r1, full_horizon);
            pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
        }
    }

    // Win-Gated Zero-Eviction Geometric Wing + Orthogonal Specialist Breakthrough Pass:
    // Runs ONLY when Pass 1A+1B lack a clean 2/2 win (0ms on won battles, ZERO eviction of Pass 1B/1D!).
    // Tests Left/Right wing focus, Ambush Kiting, and orthogonal specialists (BossRushDirect, SiegePush, SafeKite)!
    let has_2of2_pre_wing = pool.iter().any(|c| c.stats.seeds_run >= 2 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0);
    if !has_2of2_pre_wing && !is_esc_map_pre && full_horizon >= 5 {
        let mut wing_specs: Vec<(PolicyStyle, bool, i8, PlayoutSchedule, bool)> = Vec::new();
        if !inp.rout_victory_only && ctx.boss_slot != NONE {
            wing_specs.push((PolicyStyle::Phalanx, true, 8, PlayoutSchedule::single(PlayoutMode::SafeBossCorridor), true));
            wing_specs.push((PolicyStyle::BossStrike, false, 4, PlayoutSchedule::single(PlayoutMode::BossRushDirect), true));
            if full_horizon >= 8 {
                let sw_b = (full_horizon / 3).clamp(2, 6);
                wing_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, sw_b, PlayoutMode::BossRushDirect), true));
            }
            if full_horizon >= 10 {
                let sw_c = (full_horizon / 2).clamp(6, 14);
                wing_specs.push((PolicyStyle::Phalanx, true, 8, PlayoutSchedule::two_phase(PlayoutMode::SafeBossCorridor, sw_c, PlayoutMode::BossRushDirect), true));
                wing_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, sw_c, PlayoutMode::SafeBossCorridor), true));
            }
        }
        wing_specs.push((PolicyStyle::Assault, false, 5, PlayoutSchedule::single(PlayoutMode::SiegePush), true));
        wing_specs.push((PolicyStyle::Phalanx, true, 6, PlayoutSchedule::single(PlayoutMode::SafeKite), true));
        wing_specs.push((PolicyStyle::BaitSafe, true, 10, PlayoutSchedule::single(PlayoutMode::FortressHold), true));
        if full_horizon >= 8 {
            wing_specs.push((PolicyStyle::Phalanx, true, 6, PlayoutSchedule::two_phase(PlayoutMode::SafeKite, 4, PlayoutMode::SiegePush), true));
            wing_specs.push((PolicyStyle::BaitSafe, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 6, PlayoutMode::Phalanx), true));
        }
        if ctx.init_enemy_count >= 5 && full_horizon >= 8 {
            wing_specs.push((PolicyStyle::Phalanx, true, -1, PlayoutSchedule::two_phase(PlayoutMode::PhalanxLeft, 6, PlayoutMode::Phalanx), false));
            wing_specs.push((PolicyStyle::Phalanx, true, 1, PlayoutSchedule::two_phase(PlayoutMode::PhalanxRight, 6, PlayoutMode::Phalanx), false));
        }
        if (inp.ambushes.iter().any(|az| az.x1 == 255) || ctx.has_area_ambushes) && full_horizon >= 8 {
            wing_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::single(PlayoutMode::KiteAmbush), false));
            wing_specs.push((PolicyStyle::Assault, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 3, PlayoutMode::KiteAmbush), false));
        }
        if has_special_duel || ctx.all_switch_mask != 0 {
            wing_specs.push((PolicyStyle::SpecialWin, false, -1, PlayoutSchedule::single(PlayoutMode::SpecialWinLeft), false));
            wing_specs.push((PolicyStyle::SpecialWin, false, 1, PlayoutSchedule::single(PlayoutMode::SpecialWinRight), false));
        }
        let any_pool_win_pre_wing = pool.iter().any(|c| c.stats.wins > 0 && c.v_dead == 0);
        let best_pool_ehp = pool
            .iter()
            .filter(|c| c.stats.seeds_run > 0 && c.stats.vip_dead == 0)
            .map(|c| c.stats.foe_hp_sum / (c.stats.seeds_run as f32))
            .fold(1.0f32, f32::min);
        let stall_break_ok = !any_pool_win_pre_wing && (best_pool_ehp >= 0.96 || ctx.rem_turns <= 12);
        let mut wing_hits: Vec<(f64, PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>, PlayoutResult, Option<PlayoutResult>)> = Vec::new();
        for (style, flank_esc, side, schedule, strict_spec) in wing_specs {
            let plan = if side != 0 {
                generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, side, 0, false)
            } else {
                get_or_gen_plan(&pool, style, flank_esc, &mut sc_buf)
            };
            if plan.is_empty() || pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                continue;
            }
            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
            if strict_spec {
                // Orthogonal specialist (STRICTLY win-gated — NEVER promote 0%-win boss rushes that kill VIP on #27!):
                // - When pool ALREADY has a winner (e.g. #37), require 2/2 clean win (ZERO suicide rushes!).
                // - When pool has 0 wins (e.g. #14/#18/#22/#39/#42/#47), accept 1/2 clean win with 0 VIP dead on BOTH seeds,
                //   OR late-clock / zero-damage stall breaker dealing >= 16% more total damage with 0 VIP dead!
                let cand_win = r0.won && !r0.vip_dead;
                let cand_stall = stall_break_ok && !r0.vip_dead && r0.enemy_hp_ratio + 0.14 < best_pool_ehp;
                if cand_win || cand_stall {
                    let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                    let avg_ehp = (r0.enemy_hp_ratio + r1.enemy_hp_ratio) * 0.5;
                    let pass_2of2 = cand_win && r1.won && !r1.vip_dead;
                    let pass_1of2_desp = !any_pool_win_pre_wing && cand_win && !r1.vip_dead;
                    let pass_stall = stall_break_ok && !r0.vip_dead && !r1.vip_dead && avg_ehp + 0.16 < best_pool_ehp;
                    if pass_2of2 || pass_1of2_desp || pass_stall {
                        let rank = (if pass_2of2 { 2_500_000.0 } else if pass_1of2_desp { 2_000_000.0 } else { 0.0 })
                            + (1.0 - avg_ehp as f64) * 450_000.0
                            - ((r0.ally_deaths + r1.ally_deaths) as f64) * 18_000.0;
                        wing_hits.push((rank, style, flank_esc, schedule, plan, r0, Some(r1)));
                    }
                }
            } else {
                let strict_prog_break = !any_pool_win_pre_wing && !r0.vip_dead && r0.enemy_hp_ratio + 0.14 < best_pool_ehp;
                if (r0.won && !r0.vip_dead) || strict_prog_break {
                    let rank = (if r0.won { 2_000_000.0 } else { 0.0 })
                        + (1.0 - r0.enemy_hp_ratio as f64) * 400_000.0
                        - (r0.ally_deaths as f64) * 35_000.0;
                    wing_hits.push((rank, style, flank_esc, schedule, plan, r0, None));
                }
            }
        }
        wing_hits.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, style, flank_esc, schedule, plan, r0, r1_opt) in wing_hits.into_iter().take(3) {
            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                &root, &plan, style, inp, &ctx, false, flank_esc, false, style == PolicyStyle::BossStrike,
                verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
            );
            let mut stats = PlayoutStats::new();
            stats.add(&r0, full_horizon);
            let r1 = r1_opt.unwrap_or_else(|| {
                run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run)
            });
            stats.add(&r1, full_horizon);
            pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
        }
    } else if !has_2of2_pre_wing && is_esc_map_pre && full_horizon >= 4 {
        // Win-Gated Zero-Eviction Threat-Aware Escape Flank + Rearguard Screen Pass (e.g. #12, #17, #20, #40!)
        // + Map-Switch -> Exit Synergy (e.g. #43 Wan2 drawbridge switch unlocking capture courtyard!).
        // Strictly win-gated (ZERO eviction, ZERO 0%-win noise on #17 or #43!).
        let any_esc_win_pre = pool.iter().any(|c| c.stats.wins > 0 && c.v_dead == 0);
        let mut esc_extra: Vec<(PolicyStyle, bool, i8, PlayoutSchedule)> = vec![
            (PolicyStyle::Escape, true, 9, PlayoutSchedule::single(PlayoutMode::EscapeRearguard)),
            (PolicyStyle::Escape, false, -3, PlayoutSchedule::single(PlayoutMode::EscapeFlankLeft)),
            (PolicyStyle::Escape, false, 3, PlayoutSchedule::single(PlayoutMode::EscapeFlankRight)),
        ];
        if full_horizon >= 6 {
            esc_extra.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 2, PlayoutMode::EscapeFlank)));
            esc_extra.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 2, PlayoutMode::EscapeDirect)));
            esc_extra.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 3, PlayoutMode::EscapeFlank)));
            esc_extra.push((PolicyStyle::Escape, true, 9, PlayoutSchedule::two_phase(PlayoutMode::EscapeRearguard, 3, PlayoutMode::EscapeDirect)));
            esc_extra.push((PolicyStyle::Escape, true, 9, PlayoutSchedule::two_phase(PlayoutMode::EscapeRearguard, 4, PlayoutMode::EscapeFlank)));
            esc_extra.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 2, PlayoutMode::EscapeFlankLeft)));
            esc_extra.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 2, PlayoutMode::EscapeFlankRight)));
            esc_extra.push((PolicyStyle::Assault, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 2, PlayoutMode::EscapeFlankLeft)));
            esc_extra.push((PolicyStyle::Assault, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 2, PlayoutMode::EscapeFlankRight)));
        }
        if (ctx.total_team_hp_items == 0 || (!ctx.has_band_unit && !ctx.has_area_heal))
            && !ctx.all_rec_coords.is_empty()
            && full_horizon >= 10
        {
            esc_extra.push((PolicyStyle::SafeFarm, true, 12, PlayoutSchedule::single(PlayoutMode::RecShuttleFarm)));
            esc_extra.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::single(PlayoutMode::FortressHold)));
            if full_horizon >= 14 {
                esc_extra.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 10, PlayoutMode::EscapeFlank)));
                esc_extra.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 10, PlayoutMode::EscapeFlank)));
            }
            esc_extra.push((PolicyStyle::Escape, true, 0, PlayoutSchedule::two_phase(PlayoutMode::EscapeFlank, 4, PlayoutMode::RecShuttleFarm)));
            esc_extra.push((PolicyStyle::Escape, true, 0, PlayoutSchedule::two_phase(PlayoutMode::EscapeFlank, 6, PlayoutMode::RecShuttleFarm)));
            esc_extra.push((PolicyStyle::Escape, true, 0, PlayoutSchedule::two_phase(PlayoutMode::EscapeFlank, 8, PlayoutMode::RecShuttleFarm)));
            esc_extra.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 4, PlayoutMode::RecShuttleFarm)));
            esc_extra.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 6, PlayoutMode::RecShuttleFarm)));
        }
        if ctx.all_switch_mask != 0 && full_horizon >= 6 {
            esc_extra.push((PolicyStyle::SpecialWin, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SpecialWinDirect, 3, PlayoutMode::EscapeDirect)));
            esc_extra.push((PolicyStyle::SpecialWin, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SpecialWinDirect, 6, PlayoutMode::EscapeDirect)));
        }
        for (style, flank_esc, side, sched) in esc_extra {
            let plan = if side != 0 {
                generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, side, 0, false)
            } else {
                get_or_gen_plan(&pool, style, flank_esc, &mut sc_buf)
            };
            if plan.is_empty() || pool.iter().any(|c| c.plan == plan && c.schedule == sched) {
                continue;
            }
            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, sched, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
            if r0.won && !r0.vip_dead {
                let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, sched, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                if !any_esc_win_pre || (r1.won && !r1.vip_dead) {
                    let is_esc = sched.is_escape_final() || style == PolicyStyle::Escape;
                    let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                        &root, &plan, style, inp, &ctx, is_esc, flank_esc, false, false,
                        verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                    );
                    let mut stats = PlayoutStats::new();
                    stats.add(&r0, full_horizon);
                    stats.add(&r1, full_horizon);
                    pool.push(PoolCand { style, flank_esc, schedule: sched, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
                }
            }
        }
    }

    // Dedicated Win-Gated Exit-Bonus Fight-Then-Exit Pass:
    // On maps where the exit carries a strictly higher team EXP bonus (e.g. +50 all allies vs +0 boss kill),
    // raw Escape or early BossStrike often already wins 2/2 in Pass 1A (`has_2of2_pre_wing == true`), causing
    // Pass 1C above to be skipped. Explicitly test coordinated Fight-First -> Exit/ExitHoldFarm schedules here
    // (strictly 2/2 win-gated, ZERO eviction!) so squads wipe waves together with 0 retreats before claiming exit!
    let killable_init_foes_pre = (PLAYER_SLOTS..UNIT_SLOTS)
        .filter(|&es| {
            if inp.sim.units[es].status != status::FIELD {
                return false;
            }
            let es_u8 = es as u8;
            let prot_boss = !inp.rout_victory_only
                && es_u8 == ctx.boss_slot
                && (inp.exit_bonus_exp > inp.combat_bonus_exp || inp.directive.win_method == 1);
            !prot_boss && !inp.directive.is_keep_alive(es_u8)
        })
        .count();
    let has_exit_bonus_items = inp.exit_bonus_exp > inp.combat_bonus_exp && ctx.total_team_hp_items > 0;
    let dir_wants_fight_before_exit = inp.directive.active
        && inp.directive.phase == 0
        && inp.directive.forbid_early_end()
        && !inp.directive.is_closeout(inp.turn.saturating_add(1))
        && killable_init_foes_pre >= 2;
    if is_esc_map_pre
        && inp.preferred_victory != 1
        && inp.allow_farm_now
        && full_horizon >= 8
        && (has_exit_bonus_items || dir_wants_fight_before_exit)
    {
        let mut eb_specs: Vec<(PolicyStyle, bool, i8, PlayoutSchedule)> = vec![
            (PolicyStyle::Phalanx, true, 10, PlayoutSchedule::single(PlayoutMode::FortressHold)),
            (PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 4, PlayoutMode::EscapeFlank)),
            (PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 8, PlayoutMode::EscapeFlank)),
            (PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 8, PlayoutMode::EscapeFlank)),
            (PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 8, PlayoutMode::ExitHoldFarm)),
            (PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 10, PlayoutMode::ExitHoldFarm)),
        ];
        if has_exit_bonus_items {
            eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 6, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 6, PlayoutMode::ExitHoldFarm)));
            eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 10, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 10, PlayoutMode::ExitHoldFarm)));
        }
        if dir_wants_fight_before_exit {
            eb_specs.push((PolicyStyle::Assault, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 4, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::Assault, false, 0, PlayoutSchedule::two_phase(PlayoutMode::SiegeBreach, 8, PlayoutMode::EscapeFlank)));
        }
        if full_horizon >= 16 {
            if has_exit_bonus_items {
                eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 16, PlayoutMode::EscapeFlank)));
                eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 16, PlayoutMode::ExitHoldFarm)));
            }
            eb_specs.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 14, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 16, PlayoutMode::ExitHoldFarm)));
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 14, PlayoutMode::EscapeFlank)));
        }
        if full_horizon >= 22 {
            if has_exit_bonus_items {
                eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 22, PlayoutMode::EscapeFlank)));
                eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 22, PlayoutMode::ExitHoldFarm)));
            }
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 20, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 20, PlayoutMode::ExitHoldFarm)));
        }
        if ctx.has_area_ambushes {
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::KiteAmbush, 12, PlayoutMode::EscapeFlank)));
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::KiteAmbush, 14, PlayoutMode::ExitHoldFarm)));
            if full_horizon >= 18 {
                eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::KiteAmbush, 18, PlayoutMode::ExitHoldFarm)));
            }
            if full_horizon >= 22 {
                eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::KiteAmbush, 22, PlayoutMode::EscapeFlank)));
            }
        }
        if !ctx.all_rec_coords.is_empty() && !ctx.has_band_unit && !ctx.has_area_heal && full_horizon >= 10 {
            eb_specs.push((PolicyStyle::Phalanx, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Phalanx, 6, PlayoutMode::RecShuttleFarm)));
            if full_horizon >= 14 && ctx.tracked_ours.len() >= 3 {
                if has_exit_bonus_items {
                    eb_specs.push((PolicyStyle::BaitSafe, true, 0, PlayoutSchedule::two_phase(PlayoutMode::Defense, 10, PlayoutMode::RecShuttleFarm)));
                }
                eb_specs.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 8, PlayoutMode::RecShuttleFarm)));
                eb_specs.push((PolicyStyle::Phalanx, true, 10, PlayoutSchedule::two_phase(PlayoutMode::FortressHold, 12, PlayoutMode::RecShuttleFarm)));
            }
        }
        let any_eb_win_pre = pool.iter().any(|c| c.stats.wins > 0 && c.v_dead == 0);
        for (style, flank_esc, side, sched) in eb_specs {
            let plan = if side != 0 {
                generate_seed_plan_full(inp, &inp.sim, &ctx, style, &mut sc_buf, flank_esc, side, 0, false)
            } else {
                get_or_gen_plan(&pool, style, flank_esc, &mut sc_buf)
            };
            if plan.is_empty() || pool.iter().any(|c| c.plan == plan && c.schedule == sched) {
                continue;
            }
            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, sched, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
            if r0.won && !r0.vip_dead {
                let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, sched, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                if !any_eb_win_pre || (r1.won && !r1.vip_dead) {
                    let is_esc = sched.is_escape_final() || style == PolicyStyle::Escape;
                    let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                        &root, &plan, style, inp, &ctx, is_esc, flank_esc, false, false,
                        verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                    );
                    let mut stats = PlayoutStats::new();
                    stats.add(&r0, full_horizon);
                    stats.add(&r1, full_horizon);
                    pool.push(PoolCand { style, flank_esc, schedule: sched, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
                }
            }
        }
    }

    // =========================================================================
    // PASS 1D: Closed-Loop Multi-Turn Policy Beam Breakthrough!
    // Triggers ONLY when Pass 1A+1B did NOT already find a clean 2/2 winner (ZERO cost on easy battles!).
    // Discovers adaptive multi-turn sequences (e.g. EscRight×3 -> EscDir×3 -> Phalanx -> EscLeft -> EscDir×6
    // on #17 연주, or 17-turn canyon breakout on #12 하비, or multi-stage sieges on #9 태산) with Pareto diversity!
    // =========================================================================
    let boss_guards_exit_beam = ctx.boss_slot != NONE
        && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD
        && inp.escape_coords.iter().any(|&(ex, ey)| {
            manhattan(
                inp.sim.units[ctx.boss_slot as usize].x as usize,
                inp.sim.units[ctx.boss_slot as usize].y as usize,
                ex as usize,
                ey as usize,
            ) == 0
        });
    let is_esc_beam = ctx.escape_reachable && !inp.escape_coords.is_empty() && !boss_guards_exit_beam;
    let has_clean_2of2 = pool.iter().any(|c| {
        c.stats.seeds_run >= 2
            && c.stats.wins == c.stats.seeds_run
            && c.v_dead == 0
            && (!is_esc_beam || c.stats.vip_worst_hp >= 0.55)
    });
    let has_instant_special_win = ctx.has_victory_switches
        || inp.duels.iter().any(|d| {
            (d.ends_battle || (d.is_defect && d.enemy_slot == ctx.boss_slot))
                && inp.sim.units[d.ally_slot as usize].status == status::FIELD
                && inp.sim.units[d.enemy_slot as usize].status == status::FIELD
        });
    let has_special_obj = has_instant_special_win
        || ctx.all_switch_mask != 0
        || inp.duels.iter().any(|d| {
            d.is_map_unlock
                && inp.sim.units[d.ally_slot as usize].status == status::FIELD
                && inp.sim.units[d.enemy_slot as usize].status == status::FIELD
        });
    if !has_clean_2of2 && full_horizon >= 4 && ctx.leader_slot != NONE {
        let stride = if is_esc_beam || has_instant_special_win { 1usize } else { 2usize };
        let beam_w = if is_esc_beam { 6usize } else { 5usize };
        let step_cap = if is_esc_beam { 1_350u32 } else if has_instant_special_win { 720u32 } else { 480u32 };
        let max_plies = ((full_horizon + stride - 1) / stride).min(24);

        // Each action is an exact (PlayoutMode, PolicyStyle, flank, esc_side) tuple so PlayoutSchedule::from_modes_with_ov
        // replays the EXACT discovered multi-turn spatial+policy sequence cleanly across all 5-7 Pass-3 verification seeds!
        let any_pool_win_pre_beam = pool.iter().any(|c| c.stats.wins > 0 && c.v_dead == 0);
        let beam_actions: Vec<(PlayoutMode, PolicyStyle, bool, i8)> = if is_esc_beam {
            let mut acts = vec![
                (PlayoutMode::EscapeDirect, PolicyStyle::Escape, false, 0),
                (PlayoutMode::EscapeFlank, PolicyStyle::Escape, true, 0),
                (PlayoutMode::EscapeLeft, PolicyStyle::Escape, false, -1),
                (PlayoutMode::EscapeRight, PolicyStyle::Escape, false, 1),
                (PlayoutMode::SiegeBreach, PolicyStyle::Assault, false, 0),
                (PlayoutMode::Phalanx, PolicyStyle::Phalanx, true, 0),
            ];
            if ctx.all_switch_mask != 0 {
                acts.push((PlayoutMode::SpecialWinDirect, PolicyStyle::SpecialWin, false, 0));
            }
            acts
        } else {
            let mut acts = vec![
                (PlayoutMode::Phalanx, PolicyStyle::Phalanx, true, 0),
                (PlayoutMode::SiegeBreach, PolicyStyle::Assault, false, 0),
                (PlayoutMode::Heal, PolicyStyle::RegroupHeal, true, 0),
                (PlayoutMode::Defense, PolicyStyle::BaitSafe, true, 0),
                (PlayoutMode::BossRush, PolicyStyle::BossStrike, false, 0),
            ];
            if !any_pool_win_pre_beam && ctx.all_switch_mask == 0 {
                acts.push((PlayoutMode::SiegePush, PolicyStyle::Assault, false, 5));
                if !inp.rout_victory_only && ctx.boss_slot != NONE {
                    acts.push((PlayoutMode::BossRushDirect, PolicyStyle::BossStrike, false, 4));
                }
            }
            if !ctx.choke_coords.is_empty() && (inp.turn as usize) < 12 && ctx.rem_turns > ctx.finish_buffer + 9 {
                acts.push((PlayoutMode::ChokeHold, PolicyStyle::ChokeHold, true, 0));
            }
            if !inp.duels.is_empty() || ctx.all_switch_mask != 0 {
                acts.push((PlayoutMode::SpecialWinDirect, PolicyStyle::SpecialWin, false, 0));
                acts.push((PlayoutMode::SpecialWin, PolicyStyle::SpecialWin, true, 0));
            }
            if inp.survive_victory_turn > 0 || !inp.npc_exits.is_empty() {
                acts.push((PlayoutMode::SurviveHold, PolicyStyle::SurviveHold, true, 0));
            }
            acts
        };

        #[derive(Clone)]
        struct BeamNode {
            state: RolloutState,
            spawned: [bool; 64],
            modes: [PlayoutMode; 24],
            vip_ov: [(u8, u8); 24],
            modes_len: u8,
            first_style: PolicyStyle,
            first_flank: bool,
            first_plan: Vec<DirectAction>,
            sc_primary: f64,
            sc_safe: f64,
        }

        let mut beam_winners: Vec<BeamNode> = Vec::new();
        let mut best_fallback_beam: Option<BeamNode> = None;
        let mut beam_grid_buf = vec![NONE; st.width * st.height];

        let any_esc_win_in_pool = pool.iter().any(|c| c.stats.wins > 0 && c.v_dead == 0);
        let esc_flank_actions: [(PlayoutMode, PolicyStyle, bool, i8); 7] = [
            (PlayoutMode::EscapeRearguard, PolicyStyle::Escape, true, 9),
            (PlayoutMode::EscapeDirect, PolicyStyle::Escape, false, 0),
            (PlayoutMode::EscapeFlank, PolicyStyle::Escape, true, 0),
            (PlayoutMode::EscapeFlankLeft, PolicyStyle::Escape, false, -3),
            (PlayoutMode::EscapeFlankRight, PolicyStyle::Escape, false, 3),
            (PlayoutMode::SiegeBreach, PolicyStyle::Assault, false, 0),
            (PlayoutMode::Phalanx, PolicyStyle::Phalanx, true, 0),
        ];
        let mut combat_spec_actions: Vec<(PlayoutMode, PolicyStyle, bool, i8)> = vec![
            (PlayoutMode::Phalanx, PolicyStyle::Phalanx, true, 0),
            (PlayoutMode::SiegeBreach, PolicyStyle::Assault, false, 0),
            (PlayoutMode::SiegePush, PolicyStyle::Assault, false, 5),
            (PlayoutMode::Heal, PolicyStyle::RegroupHeal, true, 0),
            (PlayoutMode::FortressHold, PolicyStyle::BaitSafe, true, 10),
        ];
        if !inp.rout_victory_only && ctx.boss_slot != NONE {
            combat_spec_actions.push((PlayoutMode::SafeBossCorridor, PolicyStyle::Phalanx, true, 8));
            combat_spec_actions.push((PlayoutMode::BossRush, PolicyStyle::BossStrike, false, 0));
            combat_spec_actions.push((PlayoutMode::BossRushDirect, PolicyStyle::BossStrike, false, 4));
        }
        if !inp.duels.is_empty() || ctx.all_switch_mask != 0 {
            combat_spec_actions.push((PlayoutMode::SpecialWinDirect, PolicyStyle::SpecialWin, false, 0));
            combat_spec_actions.push((PlayoutMode::SpecialWin, PolicyStyle::SpecialWin, true, 0));
        }
        let beam_passes: Vec<(u32, bool)> = if is_esc_beam && !any_esc_win_in_pool {
            vec![(seeds_7[0], false), (seeds_7[1], false), (seeds_7[0], true)]
        } else if is_esc_beam {
            vec![(seeds_7[0], false), (seeds_7[1], false)]
        } else {
            vec![(seeds_7[0], false), (seeds_7[0], true)]
        };
        let mut flank_beam_won = false;
        for (b_pass, &(beam_seed, use_flank_sides)) in beam_passes.iter().enumerate() {
            if !beam_winners.is_empty() {
                break;
            }
            let cur_beam_actions: &[(PlayoutMode, PolicyStyle, bool, i8)] = if use_flank_sides {
                flank_beam_won = true;
                if is_esc_beam {
                    &esc_flank_actions
                } else {
                    &combat_spec_actions
                }
            } else {
                &beam_actions
            };
            let pass_cap = if b_pass == 0 {
                step_cap
            } else if use_flank_sides && is_esc_beam {
                1_150u32
            } else if use_flank_sides && has_special_obj {
                720u32
            } else if use_flank_sides {
                480u32
            } else if is_esc_beam {
                800u32
            } else {
                340u32
            };
            let mut beam = vec![BeamNode {
                state: root.clone(),
                spawned: [false; 64],
                modes: [PlayoutMode::Phalanx; 24],
                vip_ov: [(0xff, 0xff); 24],
                modes_len: 0,
                first_style: PolicyStyle::Phalanx,
                first_flank: true,
                first_plan: Vec::new(),
                sc_primary: 0.0,
                sc_safe: 0.0,
            }];
            let mut beam_steps = 0u32;

            'beam_outer: for ply in 0..max_plies {
                let mut next_beam: Vec<BeamNode> = Vec::new();
                for node in &beam {
                    // Build policy expansions + multi-ply VIP / exit-runner spatial tile branching so VIP or
                    // dedicated exit runner can thread narrow canyons during Escape AND dodge killboxes!
                    let mut expansions: Vec<(PlayoutMode, PolicyStyle, bool, i8, Option<Vec<DirectAction>>, (u8, u8))> = cur_beam_actions
                        .iter()
                        .map(|&(pm, style, flank, side)| (pm, style, flank, side, None, (0xff, 0xff)))
                        .collect();
                    let esc_branch_slot = if is_esc_beam {
                        ctx.exit_runner_slot(inp, &node.state.sim)
                    } else {
                        ctx.leader_slot
                    };
                    if is_esc_beam
                        && esc_branch_slot != NONE
                        && node.state.sim.units[esc_branch_slot as usize].status == status::FIELD
                    {
                        let base_esc_side = if use_flank_sides { 9i8 } else { 0i8 };
                        let base_esc_mode = if use_flank_sides { PlayoutMode::EscapeRearguard } else { PlayoutMode::EscapeFlank };
                        let base_plan = generate_seed_plan_full(
                            inp,
                            &node.state.sim,
                            &ctx,
                            PolicyStyle::Escape,
                            &mut sc_buf,
                            true,
                            base_esc_side,
                            node.state.triggered_switch_mask,
                            false,
                        );
                        if let (Some(v_idx), Some(ref emap)) = (
                            base_plan.iter().position(|a| a.slot == esc_branch_slot),
                            ctx.escape_map.as_ref(),
                        ) {
                            let tiles = crate::planner::candidates::reachable_tiles(
                                st,
                                &node.state.sim,
                                esc_branch_slot,
                                &mut beam_grid_buf,
                            );
                            let mut scored_tiles: Vec<(u8, u16, u8, usize, usize)> = tiles
                                .into_iter()
                                .filter(|&(tx, ty)| {
                                    let occupied = base_plan.iter().enumerate().any(|(i, a)| {
                                        i != v_idx && a.dest_x as usize == tx && a.dest_y as usize == ty
                                    });
                                    !occupied
                                        && (tx as u8 != base_plan[v_idx].dest_x || ty as u8 != base_plan[v_idx].dest_y)
                                })
                                .map(|(tx, ty)| {
                                    let mut near_foes = 0u8;
                                    for s in PLAYER_SLOTS..UNIT_SLOTS {
                                        let eu = &node.state.sim.units[s];
                                        if eu.status == status::FIELD
                                            && (eu.flags & unit_flag::CONFUSED) == 0
                                            && manhattan(tx, ty, eu.x as usize, eu.y as usize) <= 4
                                        {
                                            near_foes = near_foes.saturating_add(1);
                                        }
                                    }
                                    let idx = ty * st.width + tx;
                                    let amb_pen = if ctx.ambush_threat[idx] > 0 { 1u8 } else { 0u8 };
                                    (amb_pen, emap[idx], near_foes, tx, ty)
                                })
                                .collect();
                            scored_tiles.sort_by_key(|&(amb, ed, nf, _, _)| (amb, ed, nf));
                            let mut picked: Vec<(usize, usize)> = Vec::new();
                            let fast_quota = if ply == 0 { 6usize } else { 2usize };
                            let sep_req = if ply == 0 { 0usize } else { 2usize };
                            for &(_, _, _, tx, ty) in &scored_tiles {
                                if sep_req == 0 || picked.iter().all(|&(px, py)| manhattan(px, py, tx, ty) >= sep_req) {
                                    picked.push((tx, ty));
                                    if picked.len() >= fast_quota {
                                        break;
                                    }
                                }
                            }
                            // Plus evasive low-threat tiles closest to exit (dodges encirclement on #40 Mai & #12 Habi!)
                            scored_tiles.sort_by_key(|&(amb, ed, nf, _, _)| (amb, nf, ed));
                            let mut safest_tile: Option<(usize, usize)> = None;
                            let safe_quota = if ply == 0 { 2usize } else { 1usize };
                            let mut safe_added = 0usize;
                            for &(_, _, _, tx, ty) in &scored_tiles {
                                if safest_tile.is_none() {
                                    safest_tile = Some((tx, ty));
                                }
                                if picked.iter().all(|&(px, py)| manhattan(px, py, tx, ty) >= if ply == 0 { 1 } else { 2 }) {
                                    picked.push((tx, ty));
                                    safe_added += 1;
                                    if safe_added >= safe_quota {
                                        break;
                                    }
                                }
                            }
                            for (tx, ty) in picked {
                                let mut alt = base_plan.clone();
                                alt[v_idx] = DirectAction {
                                    slot: esc_branch_slot,
                                    dest_x: tx as u8,
                                    dest_y: ty as u8,
                                    kind: DirectKind::Wait,
                                    id: 0,
                                    target: NONE,
                                };
                                expansions.push((
                                    base_esc_mode,
                                    PolicyStyle::Escape,
                                    true,
                                    base_esc_side,
                                    Some(alt),
                                    (tx as u8, ty as u8),
                                ));
                            }
                            // If escaping runner is wounded and knows a heal tactic (#24..#29), test self-heal on safest tile!
                            let vu = &node.state.sim.units[esc_branch_slot as usize];
                            let vo = node.state.sim.officer_of(esc_branch_slot);
                            let vip_hp_r_now = (vo.hp as f32) / (crate::engine::rules::max_hp(vo).max(1) as f32);
                            if vip_hp_r_now < 0.78 {
                                let mut cbuf = [0u8; TACTIC_COUNT];
                                let clen = crate::engine::rules::castable_tactics_into(vo, vu.mp, &st.learn, &mut cbuf);
                                if let Some(tid) = cbuf[..clen].iter().copied().filter(|&t| (24..=29).contains(&t)).max() {
                                    if let Some((tx, ty)) = safest_tile {
                                        let mut alt_h = base_plan.clone();
                                        alt_h[v_idx] = DirectAction {
                                            slot: esc_branch_slot,
                                            dest_x: tx as u8,
                                            dest_y: ty as u8,
                                            kind: DirectKind::Tactic,
                                            id: tid,
                                            target: esc_branch_slot,
                                        };
                                        expansions.push((
                                            base_esc_mode,
                                            PolicyStyle::Escape,
                                            true,
                                            base_esc_side,
                                            Some(alt_h),
                                            ((tx as u8) | 0x80, ty as u8),
                                        ));
                                    }
                                }
                            }
                        }
                    } else if !is_esc_beam
                    && ply <= 1
                    && node.state.sim.units[ctx.leader_slot as usize].status == status::FIELD
                {
                    let vu = &node.state.sim.units[ctx.leader_slot as usize];
                    let vo = node.state.sim.officer_of(ctx.leader_slot);
                    let vip_mhp = crate::engine::rules::max_hp(vo).max(1) as f32;
                    let vip_hp_now = (vo.hp as f32) / vip_mhp;
                    let mut vip_near_foes = 0u8;
                    for s in PLAYER_SLOTS..UNIT_SLOTS {
                        let eu = &node.state.sim.units[s];
                        if eu.status == status::FIELD
                            && (eu.flags & unit_flag::CONFUSED) == 0
                            && manhattan(vu.x as usize, vu.y as usize, eu.x as usize, eu.y as usize) <= 5
                        {
                            vip_near_foes = vip_near_foes.saturating_add(1);
                        }
                    }
                    let vip_in_rein = rein_threat_at(inp, (inp.turn as i32) + 1 + (ply as i32), vu.x as usize, vu.y as usize) >= 2;
                    if (ply == 0 && (vip_hp_now < 0.78 || vip_near_foes >= 2 || vip_in_rein)) || (ply == 1 && (vip_hp_now < 0.72 || vip_in_rein)) {
                        let boss_wounded_or_close = !inp.rout_victory_only
                            && ctx.boss_slot != NONE
                            && node.state.sim.units[ctx.boss_slot as usize].status == status::FIELD
                            && {
                                let bo = node.state.sim.officer_of(ctx.boss_slot);
                                let bu = &node.state.sim.units[ctx.boss_slot as usize];
                                let b_r = (bo.hp as f32) / (crate::engine::rules::max_hp(bo).max(1) as f32);
                                b_r < 0.90 || (0..PLAYER_SLOTS).any(|os| {
                                    st.is_controllable(os as u8)
                                        && node.state.sim.units[os].status == status::FIELD
                                        && manhattan(node.state.sim.units[os].x as usize, node.state.sim.units[os].y as usize, bu.x as usize, bu.y as usize) <= 7
                                })
                            };
                        let base_modes: &[(PlayoutMode, PolicyStyle, bool)] = if boss_wounded_or_close && ply == 0 {
                            &[
                                (PlayoutMode::BossRush, PolicyStyle::BossStrike, false),
                                (PlayoutMode::Phalanx, PolicyStyle::Phalanx, true),
                            ]
                        } else if boss_wounded_or_close {
                            &[(PlayoutMode::BossRush, PolicyStyle::BossStrike, false)]
                        } else {
                            &[(PlayoutMode::Phalanx, PolicyStyle::Phalanx, true)]
                        };
                        let tiles = crate::planner::candidates::reachable_tiles(
                            st,
                            &node.state.sim,
                            ctx.leader_slot,
                            &mut beam_grid_buf,
                        );
                        let mut cbuf = [0u8; TACTIC_COUNT];
                        let heal_tid = if vip_hp_now < 0.82 {
                            let clen = crate::engine::rules::castable_tactics_into(vo, vu.mp, &st.learn, &mut cbuf);
                            cbuf[..clen].iter().copied().filter(|&t| (24..=29).contains(&t)).max()
                        } else {
                            None
                        };
                        for &(bpm, bstyle, bflank) in base_modes {
                            let base_plan = generate_seed_plan_full(
                                inp,
                                &node.state.sim,
                                &ctx,
                                bstyle,
                                &mut sc_buf,
                                bflank,
                                0,
                                node.state.triggered_switch_mask,
                                false,
                            );
                            if let Some(v_idx) = base_plan.iter().position(|a| a.slot == ctx.leader_slot) {
                                let mut best_safe: Option<((u8, u8, i32, i32), usize, usize)> = None;
                                for &(tx, ty) in &tiles {
                                    let occupied = base_plan.iter().enumerate().any(|(i, a)| {
                                        i != v_idx && a.dest_x as usize == tx && a.dest_y as usize == ty
                                    });
                                    if occupied {
                                        continue;
                                    }
                                    let idx = ty * st.width + tx;
                                    if ctx.ambush_threat[idx] >= 4 {
                                        continue;
                                    }
                                    let mut near_foes = 0u8;
                                    let mut min_d = 99i32;
                                    for s in PLAYER_SLOTS..UNIT_SLOTS {
                                        let eu = &node.state.sim.units[s];
                                        if eu.status == status::FIELD && (eu.flags & unit_flag::CONFUSED) == 0 {
                                            let d = manhattan(tx, ty, eu.x as usize, eu.y as usize) as i32;
                                            if d <= 5 {
                                                near_foes = near_foes.saturating_add(1);
                                            }
                                            if d < min_d {
                                                min_d = d;
                                            }
                                        }
                                    }
                                    let rt = rein_threat_at(inp, (inp.turn as i32) + 1 + (ply as i32), tx, ty);
                                    let amb_pen = if ctx.ambush_threat[idx] > 0 || rt >= 2 { 1u8 } else { 0u8 };
                                    let tdef = terrain_defence(node.state.sim.terrain_at(st, tx, ty)) as i32;
                                    let key = (amb_pen, near_foes.saturating_add(rt / 2), -min_d.min(8), -tdef);
                                    if best_safe.map_or(true, |(bk, _, _)| key < bk) {
                                        best_safe = Some((key, tx, ty));
                                    }
                                }
                                if let Some((_, tx, ty)) = best_safe {
                                    if tx as u8 != base_plan[v_idx].dest_x || ty as u8 != base_plan[v_idx].dest_y || base_plan[v_idx].kind != DirectKind::Wait {
                                        let mut alt = base_plan.clone();
                                        alt[v_idx] = DirectAction {
                                            slot: ctx.leader_slot,
                                            dest_x: tx as u8,
                                            dest_y: ty as u8,
                                            kind: DirectKind::Wait,
                                            id: 0,
                                            target: NONE,
                                        };
                                        expansions.push((bpm, bstyle, bflank, 0, Some(alt), (tx as u8, ty as u8)));
                                    }
                                    if let Some(tid) = heal_tid {
                                        let mut alt_h = base_plan.clone();
                                        alt_h[v_idx] = DirectAction {
                                            slot: ctx.leader_slot,
                                            dest_x: tx as u8,
                                            dest_y: ty as u8,
                                            kind: DirectKind::Tactic,
                                            id: tid,
                                            target: ctx.leader_slot,
                                        };
                                        expansions.push((bpm, bstyle, bflank, 0, Some(alt_h), ((tx as u8) | 0x80, ty as u8)));
                                    }
                                }
                            }
                        }
                    }
                    // Spatial runner branching toward an active special objective (instant-win duel, gate/victory switch, or map-unlock duel!):
                    // lets Pass 1D Beam weave the runner around ambushes/blockers directly into the objective!
                    if let Some((sp_runner, dx, dy, ignore_foe)) =
                        ctx.special_objective_target(inp, &node.state.sim, node.state.triggered_switch_mask)
                    {
                        if sp_runner != NONE && node.state.sim.units[sp_runner as usize].status == status::FIELD {
                            let base_sp = generate_seed_plan_full(
                                inp,
                                &node.state.sim,
                                &ctx,
                                PolicyStyle::SpecialWin,
                                &mut sc_buf,
                                false,
                                0,
                                node.state.triggered_switch_mask,
                                false,
                            );
                            if let Some(v_idx) = base_sp.iter().position(|a| a.slot == sp_runner) {
                                let tiles = crate::planner::candidates::reachable_tiles(
                                    st,
                                    &node.state.sim,
                                    sp_runner,
                                    &mut beam_grid_buf,
                                );
                                let goal_in_ambush = dy * st.width + dx < ctx.ambush_cells.len()
                                    && ctx.ambush_cells[dy * st.width + dx];
                                let mut sp_tiles: Vec<(u8, usize, u8, usize, usize)> = tiles
                                    .into_iter()
                                    .filter(|&(tx, ty)| {
                                        let occupied = base_sp.iter().enumerate().any(|(i, a)| {
                                            i != v_idx && a.dest_x as usize == tx && a.dest_y as usize == ty
                                        });
                                        !occupied
                                            && (tx as u8 != base_sp[v_idx].dest_x || ty as u8 != base_sp[v_idx].dest_y)
                                    })
                                    .map(|(tx, ty)| {
                                        let mut nf = 0u8;
                                        for s in PLAYER_SLOTS..UNIT_SLOTS {
                                            let eu = &node.state.sim.units[s];
                                            if eu.status == status::FIELD
                                                && s as u8 != ignore_foe
                                                && (eu.flags & unit_flag::CONFUSED) == 0
                                                && manhattan(tx, ty, eu.x as usize, eu.y as usize) <= 4
                                            {
                                                nf = nf.saturating_add(1);
                                            }
                                        }
                                        let idx = ty * st.width + tx;
                                        let amb_p = if !goal_in_ambush
                                            && (ctx.ambush_cells[idx] || ctx.ambush_threat[idx] >= 4)
                                        {
                                            1u8
                                        } else {
                                            0u8
                                        };
                                        (amb_p, manhattan(tx, ty, dx, dy), nf, tx, ty)
                                    })
                                    .collect();
                                let mut picked_sp: Vec<(usize, usize)> = Vec::new();
                                let fast_q = if use_flank_sides && ply == 0 {
                                    3usize
                                } else if use_flank_sides {
                                    2usize
                                } else {
                                    1usize
                                };
                                let safe_q = if use_flank_sides && ply == 0 { 2usize } else { 1usize };
                                sp_tiles.sort_by_key(|&(a, d, nf, _, _)| (a, d, nf));
                                for &(_, _, _, tx, ty) in &sp_tiles {
                                    if picked_sp.iter().all(|&(px, py)| manhattan(px, py, tx, ty) >= if ply == 0 { 1 } else { 2 }) {
                                        picked_sp.push((tx, ty));
                                        if picked_sp.len() >= fast_q {
                                            break;
                                        }
                                    }
                                }
                                sp_tiles.sort_by_key(|&(a, d, nf, _, _)| (a, nf, d));
                                let mut added_s = 0usize;
                                for &(_, _, _, tx, ty) in &sp_tiles {
                                    if picked_sp.iter().all(|&(px, py)| manhattan(px, py, tx, ty) >= 2) {
                                        picked_sp.push((tx, ty));
                                        added_s += 1;
                                        if added_s >= safe_q {
                                            break;
                                        }
                                    }
                                }
                                for (tx, ty) in picked_sp {
                                    let mut alt = base_sp.clone();
                                    alt[v_idx] = DirectAction {
                                        slot: sp_runner,
                                        dest_x: tx as u8,
                                        dest_y: ty as u8,
                                        kind: DirectKind::Wait,
                                        id: 0,
                                        target: NONE,
                                    };
                                    expansions.push((
                                        PlayoutMode::SpecialWinDirect,
                                        PolicyStyle::SpecialWin,
                                        false,
                                        0,
                                        Some(alt),
                                        (tx as u8, ty as u8),
                                    ));
                                }
                            }
                        }
                    }
                }
                for (pm, style, flank, side, ov_plan, ov_xy) in expansions {
                    if beam_steps >= pass_cap {
                        break 'beam_outer;
                    }
                    let mut st_cur = node.state.clone();
                    let mut sp = node.spawned;
                    let mut fp = node.first_plan.clone();
                    let mut dead = false;
                    for s_i in 0..stride {
                        if st_cur.won_turn > 0 || st_cur.vip_dead_turn > 0 || (st_cur.depth as usize) >= full_horizon {
                            break;
                        }
                        let sim_turn_1 = (inp.turn as usize) + 1 + (st_cur.depth as usize);
                        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
                            if ri < 64 && !sp[ri] && (rein.turn as usize) == sim_turn_1 {
                                sp[ri] = true;
                                inject_reinforcements(st, &mut st_cur.sim, rein);
                                if (rein.effect_flags & 16) != 0 {
                                    st_cur.victory_switches_expired = true;
                                }
                            }
                        }
                        st_cur.depth = st_cur.depth.saturating_add(1);
                        st_cur.sim.rng = crate::engine::rules::Rng::new(beam_seed.wrapping_add((st_cur.depth as u32) * 733));
                        let plan = if s_i == 0 {
                            if let Some(ref ov) = ov_plan {
                                ov.clone()
                            } else {
                                generate_seed_plan_full(
                                    inp,
                                    &st_cur.sim,
                                    &ctx,
                                    style,
                                    &mut sc_buf,
                                    flank,
                                    side,
                                    st_cur.triggered_switch_mask,
                                    false,
                                )
                            }
                        } else {
                            generate_seed_plan_full(
                                inp,
                                &st_cur.sim,
                                &ctx,
                                style,
                                &mut sc_buf,
                                flank,
                                side,
                                st_cur.triggered_switch_mask,
                                false,
                            )
                        };
                        if plan.is_empty() {
                            break;
                        }
                        if ply == 0 && s_i == 0 {
                            fp = plan.clone();
                        }
                        for act in &plan {
                            if apply_player_action_and_events(&mut st_cur, act, inp, &ctx, &mut sc_buf) {
                                break;
                            }
                        }
                        finish_turn_after_player(&mut st_cur, 0, inp, &ctx, &mut sc_buf, false);
                        beam_steps += 1;
                        sims_run += 1;
                        if st_cur.vip_dead_turn > 0 {
                            dead = true;
                            break;
                        }
                    }
                    if dead || fp.is_empty() {
                        continue;
                    }
                    let mut modes = node.modes;
                    let mut vip_ov = node.vip_ov;
                    let mlen = (node.modes_len as usize).min(23);
                    modes[mlen] = pm;
                    vip_ov[mlen] = ov_xy;
                    let new_len = (mlen + 1) as u8;
                    let f_style = if ply == 0 { style } else { node.first_style };
                    let f_flank = if ply == 0 { flank } else { node.first_flank };

                    if st_cur.won_turn > 0 {
                        let wn = BeamNode {
                            state: st_cur,
                            spawned: sp,
                            modes,
                            vip_ov,
                            modes_len: new_len,
                            first_style: f_style,
                            first_flank: f_flank,
                            first_plan: fp,
                            sc_primary: 1e9,
                            sc_safe: 1e9,
                        };
                        if !beam_winners.iter().any(|w| w.first_plan == wn.first_plan) {
                            beam_winners.push(wn);
                            let win_cap = if is_esc_beam { 4 } else { 3 };
                            if beam_winners.len() >= win_cap {
                                break 'beam_outer;
                            }
                        }
                        continue;
                    }

                    let mut foe_hp = 0i32;
                    let mut foes = 0usize;
                    for s in PLAYER_SLOTS..UNIT_SLOTS {
                        if st_cur.sim.units[s].status == status::FIELD {
                            foes += 1;
                            foe_hp += st_cur.sim.officer_of(s as u8).hp as i32;
                        }
                    }
                    let dmg_p = if ctx.init_enemy_hp > 0 {
                        ((ctx.init_enemy_hp - foe_hp).max(0) as f64) / (ctx.init_enemy_hp as f64)
                    } else {
                        1.0
                    };
                    let boss_p = if ctx.boss_slot != NONE && ctx.init_boss_hp > 0 && !inp.rout_victory_only {
                        let bhp = if st_cur.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                            st_cur.sim.officer_of(ctx.boss_slot).hp as i32
                        } else {
                            0
                        };
                        ((ctx.init_boss_hp - bhp).max(0) as f64) / (ctx.init_boss_hp as f64)
                    } else {
                        0.0
                    };
                    let vip_hp_r = if st_cur.sim.units[ctx.leader_slot as usize].status == status::FIELD {
                        let lo = st_cur.sim.officer_of(ctx.leader_slot);
                        (lo.hp as f64) / (crate::engine::rules::max_hp(lo).max(1) as f64)
                    } else {
                        0.0
                    };
                    let esc_d = if is_esc_beam {
                        let er = ctx.exit_runner_slot(inp, &st_cur.sim);
                        if er != NONE && st_cur.sim.units[er as usize].status == status::FIELD {
                            let lu = &st_cur.sim.units[er as usize];
                            ctx.escape_map.as_ref().map_or(999, |m| m[lu.y as usize * st.width + lu.x as usize]) as f64
                        } else {
                            999.0
                        }
                    } else {
                        999.0
                    };
                    let deaths = st_cur.dead_ally_mask.count_ones() as f64;
                    let sw_b = if st_cur.switch_activated { 30_000.0 } else { 0.0 };
                    let use_spec_beam = !is_esc_beam && use_flank_sides && has_special_obj;
                    let spec_d = if use_spec_beam {
                        if let Some((sr, gx, gy, _)) =
                            ctx.special_objective_target(inp, &st_cur.sim, st_cur.triggered_switch_mask)
                        {
                            if sr != NONE && st_cur.sim.units[sr as usize].status == status::FIELD {
                                let su = &st_cur.sim.units[sr as usize];
                                let d = manhattan(su.x as usize, su.y as usize, gx, gy) as f64;
                                let sidx = su.y as usize * st.width + su.x as usize;
                                let gidx = gy * st.width + gx;
                                let goal_in_amb = gidx < ctx.ambush_cells.len() && ctx.ambush_cells[gidx];
                                let amb_p = if !goal_in_amb && sidx < ctx.ambush_cells.len() && ctx.ambush_cells[sidx] {
                                    18.0
                                } else {
                                    0.0
                                };
                                d + amb_p
                            } else {
                                99.0
                            }
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    };
                    let (sc_primary, sc_safe) = if is_esc_beam {
                        (
                            -esc_d * 1_000.0 + vip_hp_r * 4_200.0 - deaths * 400.0,
                            vip_hp_r * 14_000.0 - deaths * 2_500.0 - esc_d * 420.0 + dmg_p * 12_000.0,
                        )
                    } else if use_spec_beam {
                        (
                            -spec_d * 1_400.0 + sw_b * 1.5 + boss_p * 65_000.0 + dmg_p * 35_000.0 + vip_hp_r * 12_000.0 - deaths * 4_000.0,
                            vip_hp_r * 26_000.0 - deaths * 8_000.0 - spec_d * 600.0 + dmg_p * 45_000.0 + boss_p * 45_000.0 + sw_b,
                        )
                    } else {
                        (
                            dmg_p * 100_000.0 + boss_p * 85_000.0 - (foes as f64) * 2_000.0 + vip_hp_r * 9_000.0 - deaths * 4_500.0 + sw_b,
                            vip_hp_r * 26_000.0 - deaths * 8_000.0 + dmg_p * 65_000.0 + boss_p * 45_000.0 + sw_b,
                        )
                    };
                    next_beam.push(BeamNode {
                        state: st_cur,
                        spawned: sp,
                        modes,
                        vip_ov,
                        modes_len: new_len,
                        first_style: f_style,
                        first_flank: f_flank,
                        first_plan: fp,
                        sc_primary,
                        sc_safe,
                    });
                }
            }
            if !beam_winners.is_empty() {
                break;
            }
            if next_beam.is_empty() {
                break;
            }
            // Pareto diversity pruning: keep top primary-objective + top safety-preserving states!
            let use_spec_sep = !is_esc_beam && use_flank_sides && has_special_obj;
            let primary_quota = if is_esc_beam || use_spec_sep { 4usize } else { 3usize };
            let mut kept: Vec<BeamNode> = Vec::with_capacity(beam_w);
            let push_unique = |cand: &BeamNode, dst: &mut Vec<BeamNode>, limit: usize, min_sep: usize| {
                if dst.len() >= limit {
                    return;
                }
                let tr_slot = if is_esc_beam {
                    ctx.exit_runner_slot(inp, &cand.state.sim)
                } else if use_spec_sep {
                    ctx.special_runner_slot(inp, &cand.state.sim, cand.state.triggered_switch_mask)
                } else {
                    ctx.leader_slot
                };
                let lu = &cand.state.sim.units[tr_slot as usize];
                let key = (lu.x, lu.y, cand.state.dead_ally_mask.count_ones(), cand.state.triggered_switch_mask);
                if dst.iter().all(|k| {
                    let kt = if is_esc_beam {
                        ctx.exit_runner_slot(inp, &k.state.sim)
                    } else if use_spec_sep {
                        ctx.special_runner_slot(inp, &k.state.sim, k.state.triggered_switch_mask)
                    } else {
                        ctx.leader_slot
                    };
                    let ku = &k.state.sim.units[kt as usize];
                    let same_k = (ku.x, ku.y, k.state.dead_ally_mask.count_ones(), k.state.triggered_switch_mask) == key;
                    let too_close = min_sep > 0 && manhattan(ku.x as usize, ku.y as usize, lu.x as usize, lu.y as usize) < min_sep;
                    !same_k && !too_close
                }) {
                    dst.push(cand.clone());
                }
            };
            let esc_sep = if is_esc_beam || use_spec_sep { 2usize } else { 0usize };
            next_beam.sort_by(|a, b| b.sc_primary.total_cmp(&a.sc_primary));
            for n in &next_beam {
                push_unique(n, &mut kept, primary_quota, esc_sep);
            }
            if kept.len() < primary_quota {
                for n in &next_beam {
                    push_unique(n, &mut kept, primary_quota, 0);
                }
            }
            next_beam.sort_by(|a, b| b.sc_safe.total_cmp(&a.sc_safe));
            for n in &next_beam {
                push_unique(n, &mut kept, beam_w, esc_sep);
            }
            if kept.len() < beam_w {
                for n in &next_beam {
                    push_unique(n, &mut kept, beam_w, 0);
                }
            }
            beam = kept;
        }
            if !use_flank_sides && best_fallback_beam.is_none() {
                if let Some(best_b) = beam.into_iter().next() {
                    if best_b.modes_len > 0 && !best_b.first_plan.is_empty() {
                        best_fallback_beam = Some(best_b);
                    }
                }
            }
        }

        // Promote discovered winning trajectories (or best surviving Escape progress) into Pass 1 pool!
        let from_flank_pass = flank_beam_won && !beam_winners.is_empty();
        let mut to_promote: Vec<BeamNode> = beam_winners;
        if to_promote.is_empty() {
            if let Some(best_b) = best_fallback_beam {
                to_promote.push(best_b);
            }
        }
        for bn in to_promote {
            let sched = PlayoutSchedule::from_modes_with_ov(&bn.modes[..bn.modes_len as usize], &bn.vip_ov, stride);
            if pool.iter().any(|c| c.plan == bn.first_plan && c.schedule == sched) {
                continue;
            }
            let is_esc = sched.is_escape_final() || bn.first_style == PolicyStyle::Escape;
            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                &root,
                &bn.first_plan,
                bn.first_style,
                inp,
                &ctx,
                is_esc,
                bn.first_flank,
                false,
                bn.first_style == PolicyStyle::BossStrike,
                verify_turns,
                &seeds_7[..2],
                &mut sc_buf,
                &mut sims_run,
            );
            let mut stats = PlayoutStats::new();
            for &sd in &seeds_7[..2] {
                let r = run_scheduled_playout(&root, Some(&bn.first_plan), inp, &ctx, sched, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                stats.add(&r, full_horizon);
            }
            if from_flank_pass && ((any_esc_win_in_pool && stats.wins < 2) || stats.wins == 0 || stats.vip_dead > 0) {
                continue;
            }
            pool.push(PoolCand {
                style: bn.first_style,
                flank_esc: bn.first_flank,
                schedule: sched,
                plan: bn.first_plan,
                stats,
                mc_sc,
                v_dead,
                min_vhp,
                exp_g,
                score: f64::NEG_INFINITY,
            });
        }
    }

    // =========================================================================
    // PASS 1C: Automatic `WinningCombat -> SafeFarm` Chaining (Goal 2 Lv.99 Engine!)
    // Whenever ANY non-escape schedule wins 2/2 cleanly with >= 4 spare turns on a farmable battle,
    // synthesize `win_mode(spare_sandbag=true) -> SafeFarm` so waves are cleared at full strength FIRST
    // while sparing sandbag_slot/boss_slot, then remaining turns farm EXP/Lv.99!
    // =========================================================================
    if ctx.safe_farm_allowed && full_horizon >= 7 {
        let already_clean_farm = pool.iter().any(|c| {
            let is_sf = c.style == PolicyStyle::SafeFarm || c.schedule.has_farm_phase();
            let avg_wt = (c.stats.won_turn_sum / c.stats.seeds_run.max(1)) as usize;
            is_sf
                && c.schedule.m1 != PlayoutMode::RecShuttleFarm
                && c.schedule.m1 != PlayoutMode::ExitHoldFarm
                && c.stats.seeds_run > 0
                && c.stats.wins == c.stats.seeds_run
                && c.stats.vip_worst_hp >= 0.30
                && c.v_dead == 0
                && c.stats.ally_deaths == 0
                && avg_wt + 6 >= full_horizon
        });
        if !already_clean_farm {
            // Prefer cleanest non-SpecialWin/non-BossRush winner (so we clear minions cleanly before farming), falling back to any clean winner.
            let best_win = pool
                .iter()
                .filter(|c| {
                    let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
                    !is_esc
                        && c.stats.seeds_run > 0
                        && c.stats.wins == c.stats.seeds_run
                        && c.v_dead == 0
                        && !c.schedule.has_farm_phase()
                })
                .min_by_key(|c| {
                    let is_shortcut = matches!(
                        c.schedule.m1,
                        PlayoutMode::SpecialWin | PlayoutMode::SpecialWinDirect | PlayoutMode::BossRush
                    );
                    (is_shortcut as u8, c.stats.ally_deaths, c.stats.won_turn_sum)
                })
                .cloned();
            if let Some(bw) = best_win {
                let avg_wt = (bw.stats.won_turn_sum / bw.stats.seeds_run.max(1)) as usize;
                let base_exp = (bw.stats.funnel_exp_sum / bw.stats.seeds_run.max(1) as f32).max(0.0);
                let bw_avg_deaths = (bw.stats.ally_deaths as f32) / (bw.stats.seeds_run.max(1) as f32);
                if avg_wt + 3 <= full_horizon {
                    let mut farm_chains: Vec<(PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>)> = Vec::new();
                    let sw_mid = (avg_wt / 2).clamp(1, full_horizon.saturating_sub(4).max(1));
                    let sw_early = avg_wt.saturating_sub(4).clamp(1, full_horizon.saturating_sub(4).max(1));
                    let sw_late = avg_wt.saturating_sub(2).clamp(1, full_horizon.saturating_sub(3).max(1));
                    let base_m1 = if bw.schedule.seq_len > 0 || bw.schedule.m1 == PlayoutMode::Heal {
                        PlayoutMode::Phalanx
                    } else {
                        bw.schedule.m1
                    };
                    let can_prox = !inp.rout_victory_only
                        && ctx.boss_slot != NONE
                        && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD;
                    let close_mode = if can_prox { PlayoutMode::BossRush } else { PlayoutMode::SiegeBreach };
                    if !matches!(
                        base_m1,
                        PlayoutMode::SpecialWin | PlayoutMode::SpecialWinDirect | PlayoutMode::BossRush
                    ) {
                        let spare_t1 = generate_seed_plan_with_opts(
                            inp,
                            &inp.sim,
                            &ctx,
                            bw.style,
                            &mut sc_buf,
                            bw.flank_esc,
                            0,
                            true,
                        );
                        if !spare_t1.is_empty() {
                            for &sw in &[sw_mid, sw_early, sw_late] {
                                let sched = PlayoutSchedule::two_phase(base_m1, sw, PlayoutMode::SafeFarm);
                                if !farm_chains.iter().any(|x| x.2 == sched && x.3 == spare_t1) {
                                    farm_chains.push((bw.style, bw.flank_esc, sched, spare_t1.clone()));
                                }
                                if can_prox && sw == sw_late {
                                    let psched = PlayoutSchedule::two_phase(base_m1, sw, PlayoutMode::BossProxFarm);
                                    if !farm_chains.iter().any(|x| x.2 == psched && x.3 == spare_t1) {
                                        farm_chains.push((bw.style, bw.flank_esc, psched, spare_t1.clone()));
                                    }
                                }
                            }
                            // Bounded-burst SafeFarm (6T / 12T / 18T / 24T then clean closeout!) harvests guaranteed 0-death EXP on mobile bosses!
                            for &burst in &[6usize, 12, 18, 24] {
                                if sw_late + burst + 2 <= full_horizon {
                                    let bsched = PlayoutSchedule::three_phase(base_m1, sw_late, PlayoutMode::SafeFarm, sw_late + burst, close_mode);
                                    if !farm_chains.iter().any(|x| x.2 == bsched && x.3 == spare_t1) {
                                        farm_chains.push((bw.style, bw.flank_esc, bsched, spare_t1.clone()));
                                    }
                                }
                            }
                        }
                        // Also test using bw.plan directly on Turn 1 -> switching before closeout (for big late maps!)
                        if ctx.init_enemy_count > 6 && bw.plan != spare_t1 {
                            for &sw in &[sw_early, sw_late] {
                                let sched = PlayoutSchedule::two_phase(base_m1, sw, PlayoutMode::SafeFarm);
                                if !farm_chains.iter().any(|x| x.2 == sched && x.3 == bw.plan) {
                                    farm_chains.push((bw.style, bw.flank_esc, sched, bw.plan.clone()));
                                }
                            }
                            if sw_late + 8 <= full_horizon {
                                let bsched = PlayoutSchedule::three_phase(base_m1, sw_late, PlayoutMode::SafeFarm, sw_late + 6, close_mode);
                                if !farm_chains.iter().any(|x| x.2 == bsched && x.3 == bw.plan) {
                                    farm_chains.push((bw.style, bw.flank_esc, bsched, bw.plan.clone()));
                                }
                            }
                        }
                    } else {
                        // Battle had a fast SpecialWin/BossRush win (e.g. T4 duel or T14 boss kill):
                        // (1) Follow the exact winning BossRush route and pause 2-4 turns before killing boss -> SafeFarm / BossProxFarm!
                        if base_m1 == PlayoutMode::BossRush && avg_wt >= 2 {
                            let sw_b1 = avg_wt.saturating_sub(2).clamp(1, full_horizon.saturating_sub(4).max(1));
                            let sw_b2 = avg_wt.saturating_sub(4).clamp(1, full_horizon.saturating_sub(4).max(1));
                            for &sw_b in &[sw_b1, sw_b2] {
                                let sched = PlayoutSchedule::two_phase(PlayoutMode::BossRush, sw_b, PlayoutMode::SafeFarm);
                                if !farm_chains.iter().any(|x| x.2 == sched && x.3 == bw.plan) {
                                    farm_chains.push((bw.style, bw.flank_esc, sched, bw.plan.clone()));
                                }
                                if can_prox {
                                    let psched = PlayoutSchedule::two_phase(PlayoutMode::BossRush, sw_b, PlayoutMode::BossProxFarm);
                                    if !farm_chains.iter().any(|x| x.2 == psched && x.3 == bw.plan) {
                                        farm_chains.push((bw.style, bw.flank_esc, psched, bw.plan.clone()));
                                    }
                                }
                            }
                            for &burst in &[6usize, 12, 18, 24] {
                                if sw_b1 + burst + 2 <= full_horizon {
                                    let bsched = PlayoutSchedule::three_phase(PlayoutMode::BossRush, sw_b1, PlayoutMode::SafeFarm, sw_b1 + burst, close_mode);
                                    if !farm_chains.iter().any(|x| x.2 == bsched && x.3 == bw.plan) {
                                        farm_chains.push((bw.style, bw.flank_esc, bsched, bw.plan.clone()));
                                    }
                                }
                            }
                            if can_prox {
                                let pf_t1 = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, false, 0, true);
                                if !pf_t1.is_empty() {
                                    let sched = PlayoutSchedule::single(PlayoutMode::BossProxFarm);
                                    if !farm_chains.iter().any(|x| x.2 == sched && x.3 == pf_t1) {
                                        farm_chains.push((PolicyStyle::SafeFarm, false, sched, pf_t1));
                                    }
                                }
                                let ph_sp = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 0, true);
                                if !ph_sp.is_empty() {
                                    for &sw_p in &[1usize, sw_b1] {
                                        let psched = PlayoutSchedule::two_phase(PlayoutMode::Phalanx, sw_p, PlayoutMode::BossProxFarm);
                                        if !farm_chains.iter().any(|x| x.2 == psched && x.3 == ph_sp) {
                                            farm_chains.push((PolicyStyle::Phalanx, true, psched, ph_sp.clone()));
                                        }
                                    }
                                }
                            }
                        } else if base_m1 == PlayoutMode::BossRush && avg_wt == 1 {
                            let sf_t1 = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 0, true);
                            if !sf_t1.is_empty() {
                                let sched = PlayoutSchedule::single(PlayoutMode::SafeFarm);
                                if !farm_chains.iter().any(|x| x.2 == sched && x.3 == sf_t1) {
                                    farm_chains.push((PolicyStyle::SafeFarm, true, sched, sf_t1));
                                }
                            }
                            if can_prox {
                                let pf_t1 = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, false, 0, true);
                                if !pf_t1.is_empty() {
                                    let sched = PlayoutSchedule::single(PlayoutMode::BossProxFarm);
                                    if !farm_chains.iter().any(|x| x.2 == sched && x.3 == pf_t1) {
                                        farm_chains.push((PolicyStyle::SafeFarm, false, sched, pf_t1));
                                    }
                                }
                            }
                        }
                        // (2) Also try full-strength ChokeHold/Phalanx/SiegeBreach (sparing sandbag/boss) -> SafeFarm!
                        let sw_fast = avg_wt.saturating_sub(2).clamp(1, 6);
                        let sw_t = (full_horizon / 2).clamp(3, 12);
                        for &(fst, ffl, fm) in &[
                            (PolicyStyle::ChokeHold, true, PlayoutMode::ChokeHold),
                            (PolicyStyle::Phalanx, true, PlayoutMode::Phalanx),
                            (PolicyStyle::Assault, false, PlayoutMode::SiegeBreach),
                        ] {
                            if fst == PolicyStyle::ChokeHold && ctx.choke_coords.is_empty() {
                                continue;
                            }
                            let fplan = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, fst, &mut sc_buf, ffl, 0, true);
                            if !fplan.is_empty() {
                                for &sw_try in &[1usize, sw_fast, sw_t] {
                                    let sched = PlayoutSchedule::two_phase(fm, sw_try, PlayoutMode::SafeFarm);
                                    if !farm_chains.iter().any(|x| x.2 == sched && x.3 == fplan) {
                                        farm_chains.push((fst, ffl, sched, fplan.clone()));
                                    }
                                }
                            }
                        }
                    }
                    // Immediate SafeFarm + bounded-burst SafeFarm(6T / 12T / 16T) -> closeout when near battle end or full-horizon SafeFarm risked wakeup!
                    let outnumbered_charge = ctx.nearby_charging_enemies >= 3
                        && ctx.tracked_ours.len() < ctx.init_enemy_count
                        && !(ctx.tracked_ours.len() <= 6 && !ctx.all_rec_coords.is_empty());
                    let sf_plan_imm = if outnumbered_charge {
                        Vec::new()
                    } else {
                        generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 0, true)
                    };
                    if !sf_plan_imm.is_empty() {
                        if !pool.iter().any(|c| c.style == PolicyStyle::SafeFarm && c.flank_esc && c.schedule == PlayoutSchedule::single(PlayoutMode::SafeFarm)) {
                            farm_chains.push((PolicyStyle::SafeFarm, true, PlayoutSchedule::single(PlayoutMode::SafeFarm), sf_plan_imm.clone()));
                        }
                        if avg_wt <= 6 {
                            for &burst in &[3usize, 6, 12, 16] {
                                if burst + 3 <= full_horizon && (burst <= 12 || ctx.init_enemy_count <= 2) {
                                    let bsched = PlayoutSchedule::two_phase(PlayoutMode::SafeFarm, burst, close_mode);
                                    if !farm_chains.iter().any(|x| x.2 == bsched && x.3 == sf_plan_imm) {
                                        farm_chains.push((PolicyStyle::SafeFarm, true, bsched, sf_plan_imm.clone()));
                                    }
                                }
                            }
                        }
                    }
                    if can_prox && !outnumbered_charge {
                        let pf_plan = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, false, 0, true);
                        if !pf_plan.is_empty() {
                            if !pool.iter().any(|c| c.style == PolicyStyle::SafeFarm && !c.flank_esc && c.schedule == PlayoutSchedule::single(PlayoutMode::BossProxFarm)) {
                                farm_chains.push((PolicyStyle::SafeFarm, false, PlayoutSchedule::single(PlayoutMode::BossProxFarm), pf_plan.clone()));
                            }
                            if avg_wt <= 6 {
                                for &burst in &[3usize, 6, 12, 16] {
                                    if burst + 3 <= full_horizon && (burst <= 12 || ctx.init_enemy_count <= 2) {
                                        let bsched = PlayoutSchedule::two_phase(PlayoutMode::BossProxFarm, burst, close_mode);
                                        if !farm_chains.iter().any(|x| x.2 == bsched && x.3 == pf_plan) {
                                            farm_chains.push((PolicyStyle::SafeFarm, false, bsched, pf_plan.clone()));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    // Recovery-tile RecShuttleFarm chaining: seamlessly transitions from a clean opening wave clear
                    // into RecShuttleFarm Phase B (archer boxing, rec-tile sandbag luring, full-clock EXP + safe closeout)!
                    let rec_farm_ok = (ctx.total_team_hp_items == 0 || (!ctx.has_band_unit && !ctx.has_area_heal))
                        && !ctx.all_rec_coords.is_empty();
                    if rec_farm_ok
                        && !ctx.has_victory_switches
                        && inp.survive_victory_turn == 0
                    {
                        let rs_imm = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 12, 0, true);
                        if !rs_imm.is_empty() {
                            let s_rs = PlayoutSchedule::single(PlayoutMode::RecShuttleFarm);
                            if !pool.iter().any(|c| c.schedule == s_rs) && !farm_chains.iter().any(|x| x.2 == s_rs && x.3 == rs_imm) {
                                farm_chains.push((PolicyStyle::SafeFarm, true, s_rs, rs_imm));
                            }
                        }
                        if !matches!(
                            base_m1,
                            PlayoutMode::SpecialWin | PlayoutMode::SpecialWinDirect | PlayoutMode::BossRush
                        ) {
                            let sp_t1 = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, bw.style, &mut sc_buf, bw.flank_esc, 0, true);
                            if !sp_t1.is_empty() {
                                for &sw in &[sw_early, sw_late, 1usize] {
                                    let sched = PlayoutSchedule::two_phase(base_m1, sw, PlayoutMode::RecShuttleFarm);
                                    if !farm_chains.iter().any(|x| x.2 == sched && x.3 == sp_t1) {
                                        farm_chains.push((bw.style, bw.flank_esc, sched, sp_t1.clone()));
                                    }
                                }
                            }
                        }
                    }
                    // Orthogonal Goal-2 Carry-Funnel chains (FunnelPhalanx -> SafeFarm / RecShuttleFarm / bounded burst / pure FunnelPhalanx):
                    // Runs ONLY when a clean winner already exists and promotes ONLY if win + deaths <= base + funnel_exp > 1.02x!
                    let has_funnel_climber = ctx.tracked_ours.len() >= 3
                        && ctx.tracked_ours.iter().any(|&s| {
                            let oo = inp.sim.officer_of(s);
                            (ctx.is_vip(s) && oo.level < 35)
                                || (inp.exp_weights[s as usize] >= 2.5 && oo.level < 99)
                                || (oo.level >= 12 && oo.level < 99 && !(oo.intel == 94 && oo.level >= 98))
                        });
                    if has_funnel_climber {
                        let funnel_sp = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 7, 0, true);
                        if !funnel_sp.is_empty() {
                            for &sw_f in &[sw_late, sw_mid] {
                                let fsched = PlayoutSchedule::two_phase(PlayoutMode::FunnelPhalanx, sw_f, PlayoutMode::SafeFarm);
                                if !farm_chains.iter().any(|x| x.2 == fsched && x.3 == funnel_sp) {
                                    farm_chains.push((PolicyStyle::Phalanx, true, fsched, funnel_sp.clone()));
                                }
                            }
                            if rec_farm_ok
                                && !ctx.has_victory_switches
                                && inp.survive_victory_turn == 0
                            {
                                for &sw_f in &[sw_early, sw_late] {
                                    let frs = PlayoutSchedule::two_phase(PlayoutMode::FunnelPhalanx, sw_f, PlayoutMode::RecShuttleFarm);
                                    if !farm_chains.iter().any(|x| x.2 == frs && x.3 == funnel_sp) {
                                        farm_chains.push((PolicyStyle::Phalanx, true, frs, funnel_sp.clone()));
                                    }
                                }
                            }
                            if sw_late + 8 <= full_horizon {
                                let fbsched = PlayoutSchedule::three_phase(PlayoutMode::FunnelPhalanx, sw_late, PlayoutMode::SafeFarm, sw_late + 6, close_mode);
                                if !farm_chains.iter().any(|x| x.2 == fbsched && x.3 == funnel_sp) {
                                    farm_chains.push((PolicyStyle::Phalanx, true, fbsched, funnel_sp.clone()));
                                }
                            }
                        }
                        let funnel_clean = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 7, 0, false);
                        if !funnel_clean.is_empty() {
                            let fpure = PlayoutSchedule::single(PlayoutMode::FunnelPhalanx);
                            if !farm_chains.iter().any(|x| x.2 == fpure && x.3 == funnel_clean) {
                                farm_chains.push((PolicyStyle::Phalanx, true, fpure, funnel_clean));
                            }
                        }
                    }
                    // When an exit objective carries a higher DATA kind=4 team bonus (+50 all allies, e.g. #3 Sindo / #5 Jieqiao),
                    // also synthesize active ExitHoldFarm and Combat/Funnel/RecShuttleFarm -> Escape chains so we farm the full clock and claim +50!
                    if inp.exit_bonus_exp > inp.combat_bonus_exp && ctx.escape_reachable && !inp.escape_coords.is_empty() && inp.preferred_victory != 1 {
                        let eh_plan = if exit_hold_root_esc {
                            generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true)
                        } else {
                            generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 13, 0, true)
                        };
                        if !eh_plan.is_empty() {
                            let sc_eh = PlayoutSchedule::single(PlayoutMode::ExitHoldFarm);
                            if !farm_chains.iter().any(|x| x.2 == sc_eh && x.3 == eh_plan) {
                                farm_chains.push((exit_hold_root_style, true, sc_eh, eh_plan));
                            }
                        }
                        let esc_end = PlayoutMode::EscapeFlank;
                        let esc_need = (ctx.escape_turns_needed as usize).clamp(3, full_horizon.saturating_sub(2).max(3));
                        let exit_sw_hi = full_horizon.saturating_sub(esc_need + 2).max(1);
                        let exit_sw_mid = full_horizon.saturating_sub(esc_need + 6).clamp(1, exit_sw_hi);
                        let bw_spare_exit = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, bw.style, &mut sc_buf, bw.flank_esc, 0, true);
                        let exit_p = if !bw_spare_exit.is_empty() { &bw_spare_exit } else { &bw.plan };
                        if !exit_p.is_empty() {
                            for &sw_e in &[exit_sw_hi, exit_sw_mid] {
                                let sc_e = PlayoutSchedule::two_phase(base_m1, sw_e, esc_end);
                                if !farm_chains.iter().any(|x| x.2 == sc_e && x.3 == *exit_p) {
                                    farm_chains.push((bw.style, bw.flank_esc, sc_e, exit_p.clone()));
                                }
                            }
                        }
                        if rec_farm_ok {
                            let rs_e = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 12, 0, true);
                            if !rs_e.is_empty() {
                                for &sw_e in &[exit_sw_hi, exit_sw_mid] {
                                    let sc_re = PlayoutSchedule::two_phase(PlayoutMode::RecShuttleFarm, sw_e, esc_end);
                                    if !farm_chains.iter().any(|x| x.2 == sc_re && x.3 == rs_e) {
                                        farm_chains.push((PolicyStyle::SafeFarm, true, sc_re, rs_e.clone()));
                                    }
                                }
                            }
                            let ef_p = generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true);
                            if !ef_p.is_empty() {
                                for &sw_ef in &[4usize, 6usize, 8usize] {
                                    if sw_ef + 4 <= full_horizon {
                                        let sc_er = PlayoutSchedule::two_phase(PlayoutMode::EscapeFlank, sw_ef, PlayoutMode::RecShuttleFarm);
                                        if !farm_chains.iter().any(|x| x.2 == sc_er && x.3 == ef_p) {
                                            farm_chains.push((PolicyStyle::Escape, true, sc_er, ef_p.clone()));
                                        }
                                    }
                                }
                            }
                            let fh_p = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 10, 0, true);
                            if !fh_p.is_empty() {
                                let sc_fh = PlayoutSchedule::single(PlayoutMode::FortressHold);
                                if !farm_chains.iter().any(|x| x.2 == sc_fh && x.3 == fh_p) {
                                    farm_chains.push((PolicyStyle::Phalanx, true, sc_fh, fh_p.clone()));
                                }
                                let sc_fhe = PlayoutSchedule::two_phase(PlayoutMode::FortressHold, exit_sw_mid, esc_end);
                                if !farm_chains.iter().any(|x| x.2 == sc_fhe && x.3 == fh_p) {
                                    farm_chains.push((PolicyStyle::Phalanx, true, sc_fhe, fh_p));
                                }
                            }
                        }
                        let fp_e = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 7, 0, true);
                        if !fp_e.is_empty() {
                            for &sw_e in &[exit_sw_hi, exit_sw_mid] {
                                let sc_fe = PlayoutSchedule::two_phase(PlayoutMode::FunnelPhalanx, sw_e, esc_end);
                                if !farm_chains.iter().any(|x| x.2 == sc_fe && x.3 == fp_e) {
                                    farm_chains.push((PolicyStyle::Phalanx, true, sc_fe, fp_e.clone()));
                                }
                            }
                        }
                    }
                    for (style, flank_esc, schedule, plan) in farm_chains {
                        if pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                            continue;
                        }
                        let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                        let better_deaths = (r0.ally_deaths as f32) + 0.5 < bw_avg_deaths;
                        if r0.won
                            && !r0.vip_dead
                            && (r0.ally_deaths as f32) <= bw_avg_deaths + 0.01
                            && (r0.funnel_exp > base_exp * 1.02 || (better_deaths && r0.funnel_exp >= base_exp * 0.90))
                        {
                            let is_esc_s = schedule.is_escape_final();
                            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                                &root, &plan, style, inp, &ctx, is_esc_s, flank_esc, style == PolicyStyle::SafeFarm && !is_esc_s, false,
                                verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                            );
                            let mut stats = PlayoutStats::new();
                            stats.add(&r0, full_horizon);
                            let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                            stats.add(&r1, full_horizon);
                            pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
                        }
                    }
                }
            } else if ctx.escape_reachable && !inp.escape_coords.is_empty() && inp.preferred_victory != 1 {
                // Only Escape won so far: if Escape finishes with >= 6 spare turns (e.g. #4/#5/#7/#12/#17),
                // synthesize win-gated ExitHoldFarm & Phalanx/FunnelPhalanx/SafeFarm(burst) -> Escape so we harvest real EXP/kills before exiting!
                let best_esc = pool
                    .iter()
                    .filter(|c| {
                        (c.schedule.is_escape_final() || c.style == PolicyStyle::Escape)
                            && c.stats.seeds_run >= 2
                            && c.stats.wins == c.stats.seeds_run
                            && c.v_dead == 0
                    })
                    .min_by_key(|c| (c.stats.ally_deaths, c.stats.won_turn_sum))
                    .cloned();
                if let Some(be) = best_esc {
                    let avg_wt = (be.stats.won_turn_sum / be.stats.seeds_run.max(1)) as usize;
                    let spare = full_horizon.saturating_sub(avg_wt + 4);
                    if spare >= 4 {
                        let base_exp = (be.stats.funnel_exp_sum / be.stats.seeds_run.max(1) as f32).max(0.0);
                        let be_avg_deaths = (be.stats.ally_deaths as f32) / (be.stats.seeds_run.max(1) as f32);
                        let esc_close = if be.schedule.seq_len > 0 {
                            PlayoutMode::EscapeFlank
                        } else {
                            be.schedule.final_mode()
                        };
                        let mut esc_farm_chains: Vec<(PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>)> = Vec::new();
                        // 1) ExitHoldFarm: VIP walks to & holds right outside exit while squad sweeps & farms until release_buf!
                        let eh_plan = if exit_hold_root_esc {
                            generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true)
                        } else {
                            generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 13, 0, true)
                        };
                        if !eh_plan.is_empty() {
                            let sc_eh = PlayoutSchedule::single(PlayoutMode::ExitHoldFarm);
                            esc_farm_chains.push((exit_hold_root_style, true, sc_eh, eh_plan));
                        }
                        // 2) Escape(sw) -> ExitHoldFarm: break safely to exit zone first, then hold outside exit while sweeping!
                        if avg_wt >= 2 && !be.plan.is_empty() {
                            let sw_e1 = avg_wt.saturating_sub(2).clamp(1, full_horizon.saturating_sub(4).max(1));
                            let sw_e2 = avg_wt.saturating_sub(1).clamp(1, full_horizon.saturating_sub(3).max(1));
                            for &sw_e in &[sw_e1, sw_e2] {
                                let sc_eeh = PlayoutSchedule::two_phase(esc_close, sw_e, PlayoutMode::ExitHoldFarm);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_eeh && x.3 == be.plan) {
                                    esc_farm_chains.push((be.style, be.flank_esc, sc_eeh, be.plan.clone()));
                                }
                            }
                        }
                        // 2B) EscapeFlank -> RecShuttleFarm & single RecShuttleFarm:
                        // break cleanly out of opening ambush/rear-spawns, then heal on villages, clear WAIT foes, and claim +50 exit!
                        let esc_rec_ok = (ctx.total_team_hp_items == 0 || (!ctx.has_band_unit && !ctx.has_area_heal))
                            && !ctx.all_rec_coords.is_empty();
                        if esc_rec_ok
                            && !ctx.has_victory_switches
                            && inp.survive_victory_turn == 0
                            && full_horizon >= 10
                        {
                            let ef_p = generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true);
                            if !ef_p.is_empty() {
                                let sw_short1 = avg_wt.saturating_sub(2).max(1);
                                let sw_short2 = avg_wt.saturating_sub(1).max(1);
                                for &sw_ef in &[sw_short1, sw_short2, 2usize, 3usize, 4usize, 6usize, 8usize] {
                                    if sw_ef + 4 <= full_horizon {
                                        let sc_er = PlayoutSchedule::two_phase(PlayoutMode::EscapeFlank, sw_ef, PlayoutMode::RecShuttleFarm);
                                        if !esc_farm_chains.iter().any(|x| x.2 == sc_er && x.3 == ef_p) {
                                            esc_farm_chains.push((PolicyStyle::Escape, true, sc_er, ef_p.clone()));
                                        }
                                    }
                                }
                            }
                            let rs_p = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 12, 0, true);
                            if !rs_p.is_empty() {
                                let sc_rs = PlayoutSchedule::single(PlayoutMode::RecShuttleFarm);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_rs && x.3 == rs_p) {
                                    esc_farm_chains.push((PolicyStyle::SafeFarm, true, sc_rs, rs_p));
                                }
                            }
                        }
                        if esc_rec_ok {
                            let fh_p = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 10, 0, true);
                            if !fh_p.is_empty() {
                                let sc_fh = PlayoutSchedule::single(PlayoutMode::FortressHold);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_fh && x.3 == fh_p) {
                                    esc_farm_chains.push((PolicyStyle::Phalanx, true, sc_fh, fh_p.clone()));
                                }
                                let esc_need_e = (ctx.escape_turns_needed as usize).clamp(3, full_horizon.saturating_sub(2).max(3));
                                let fh_sw = full_horizon.saturating_sub(esc_need_e + 5).max(4);
                                if fh_sw + 4 <= full_horizon {
                                    let sc_fhe = PlayoutSchedule::two_phase(PlayoutMode::FortressHold, fh_sw, esc_close);
                                    if !esc_farm_chains.iter().any(|x| x.2 == sc_fhe && x.3 == fh_p) {
                                        esc_farm_chains.push((PolicyStyle::Phalanx, true, sc_fhe, fh_p));
                                    }
                                }
                            }
                        }
                        let ph_plan = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 0, false);
                        let fp_plan = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 7, 0, false);
                        let sf_plan = generate_seed_plan_with_opts(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 0, true);
                        for &b in &[spare.min(24), (spare * 2 / 3).max(6), (spare / 3).max(4), 2usize] {
                            if b + 4 > full_horizon {
                                continue;
                            }
                            if !ph_plan.is_empty() {
                                let sc_ph = PlayoutSchedule::two_phase(PlayoutMode::Phalanx, b, esc_close);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_ph && x.3 == ph_plan) {
                                    esc_farm_chains.push((PolicyStyle::Phalanx, true, sc_ph, ph_plan.clone()));
                                }
                            }
                            if !fp_plan.is_empty() {
                                let sc_fp = PlayoutSchedule::two_phase(PlayoutMode::FunnelPhalanx, b, esc_close);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_fp && x.3 == fp_plan) {
                                    esc_farm_chains.push((PolicyStyle::Phalanx, true, sc_fp, fp_plan.clone()));
                                }
                            }
                            if !sf_plan.is_empty() {
                                let sc_sf = PlayoutSchedule::two_phase(PlayoutMode::SafeFarm, b, esc_close);
                                if !esc_farm_chains.iter().any(|x| x.2 == sc_sf && x.3 == sf_plan) {
                                    esc_farm_chains.push((PolicyStyle::SafeFarm, true, sc_sf, sf_plan.clone()));
                                }
                            }
                        }
                        for (style, flank_esc, schedule, plan) in esc_farm_chains {
                            if pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                                continue;
                            }
                            let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                            let big_exp_gain = r0.funnel_exp > base_exp * 1.35 + 200.0;
                            let fewer_deaths0 = (r0.ally_deaths as f32) + 0.5 < be_avg_deaths;
                            let death_ok0 = (r0.ally_deaths as f32) <= be_avg_deaths + if big_exp_gain { 0.50 } else { 0.01 };
                            let turn_pad = if schedule.has_farm_phase() { 0usize } else { 1usize };
                            if r0.won
                                && !r0.vip_dead
                                && (r0.won_turn as usize) + turn_pad <= full_horizon
                                && death_ok0
                                && (r0.funnel_exp > base_exp * 1.10 || (fewer_deaths0 && r0.funnel_exp >= base_exp * 0.90))
                            {
                                let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                                let death_ok1 = (r1.ally_deaths as f32) <= be_avg_deaths + if big_exp_gain { 0.50 } else { 0.01 };
                                if r1.won
                                    && !r1.vip_dead
                                    && (r1.won_turn as usize) + turn_pad <= full_horizon
                                    && death_ok1
                                {
                                    let is_esc_s = schedule.is_escape_final() || style == PolicyStyle::Escape;
                                    let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                                        &root, &plan, style, inp, &ctx, is_esc_s, flank_esc, style == PolicyStyle::SafeFarm && !is_esc_s, false,
                                        verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                                    );
                                    if v_dead == 0 {
                                        let mut stats = PlayoutStats::new();
                                        stats.add(&r0, full_horizon);
                                        stats.add(&r1, full_horizon);
                                        pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Pass 1C-Funnel: Even on non-SafeFarm battles (e.g. rout maps without sandbags or tight clocks),
    // whenever a clean 2/2 non-escape winner exists and an early VIP or carry/climber is deployed,
    // screen pure FunnelPhalanx (and bw_m1 -> FunnelPhalanx) and promote ONLY if BOTH seeds win cleanly with <= deaths and strictly higher funnel EXP!
    if full_horizon >= 5 && ctx.tracked_ours.len() >= 3 {
        let has_funnel_climber = ctx.tracked_ours.iter().any(|&s| {
            let oo = inp.sim.officer_of(s);
            (ctx.is_vip(s) && oo.level < 35)
                || (inp.exp_weights[s as usize] >= 2.5 && oo.level < 99)
                || (oo.level >= 12 && oo.level < 99 && !(oo.intel == 94 && oo.level >= 98))
        });
        let already_has_funnel = pool.iter().any(|c| c.schedule.m1 == PlayoutMode::FunnelPhalanx || c.schedule.m2 == PlayoutMode::FunnelPhalanx);
        if has_funnel_climber && !already_has_funnel {
            let best_clean_win = pool
                .iter()
                .filter(|c| {
                    let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
                    !is_esc
                        && !c.schedule.has_farm_phase()
                        && c.stats.seeds_run >= 2
                        && c.stats.wins == c.stats.seeds_run
                        && c.v_dead == 0
                })
                .min_by_key(|c| (c.stats.ally_deaths, c.stats.won_turn_sum))
                .cloned();
            if let Some(bw) = best_clean_win {
                let avg_wt = (bw.stats.won_turn_sum / bw.stats.seeds_run.max(1)) as usize;
                let base_exp = (bw.stats.funnel_exp_sum / bw.stats.seeds_run.max(1) as f32).max(0.0);
                let bw_avg_deaths = (bw.stats.ally_deaths as f32) / (bw.stats.seeds_run.max(1) as f32);
                let mut funnel_specs: Vec<(PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>)> = Vec::new();
                let fplan = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true, 7, 0, false);
                if !fplan.is_empty() {
                    funnel_specs.push((PolicyStyle::Phalanx, true, PlayoutSchedule::single(PlayoutMode::FunnelPhalanx), fplan));
                }
                if bw.schedule.seq_len == 0 && bw.schedule.m1 != PlayoutMode::Phalanx && avg_wt >= 4 && !bw.plan.is_empty() {
                    let sw_f = (avg_wt / 2).clamp(1, full_horizon.saturating_sub(2).max(1));
                    funnel_specs.push((
                        bw.style,
                        bw.flank_esc,
                        PlayoutSchedule::two_phase(bw.schedule.m1, sw_f, PlayoutMode::FunnelPhalanx),
                        bw.plan.clone(),
                    ));
                }
                for (fstyle, fflank, fsched, fp) in funnel_specs {
                    if pool.iter().any(|c| c.plan == fp && c.schedule == fsched) {
                        continue;
                    }
                    let r0 = run_scheduled_playout(&root, Some(&fp), inp, &ctx, fsched, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                    if r0.won && !r0.vip_dead && (r0.ally_deaths as f32) <= bw_avg_deaths + 0.01 && r0.funnel_exp > base_exp * 1.02 {
                        let r1 = run_scheduled_playout(&root, Some(&fp), inp, &ctx, fsched, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                        if r1.won && !r1.vip_dead && (r1.ally_deaths as f32) <= bw_avg_deaths + 0.01 {
                            let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                                &root, &fp, fstyle, inp, &ctx, false, fflank, false, false,
                                verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                            );
                            if v_dead == 0 {
                                let mut stats = PlayoutStats::new();
                                stats.add(&r0, full_horizon);
                                stats.add(&r1, full_horizon);
                                pool.push(PoolCand {
                                    style: fstyle,
                                    flank_esc: fflank,
                                    schedule: fsched,
                                    plan: fp,
                                    stats,
                                    mc_sc,
                                    v_dead,
                                    min_vhp,
                                    exp_g,
                                    score: f64::NEG_INFINITY,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // Pass 1C-TacticBurn: Zero-risk AoE (#30..#35) & Support (#21..#29) MP-harvest EXP engine!
    // Triggers ONLY when a clean 2/2 winner exists with >= 5 spare turns.
    // Supports BOTH immediate pre-combat TacticBurn AND post-combat pre-closeout TacticBurn!
    // Promotes ONLY if BOTH seeds still win 100% cleanly with >= 3 turn margin, <= deaths, and strictly higher funnel EXP!
    if inp.allow_farm_now && !ctx.has_victory_switches && full_horizon >= 7 {
        let mut has_aoe_burner = false;
        let mut has_sup_burner = false;
        let mut max_burn_casts = 0usize;
        let mut has_wounded_or_tired = false;
        let mut cbuf = [0u8; TACTIC_COUNT];
        for &os in &ctx.tracked_ours {
            let ou = &inp.sim.units[os as usize];
            let oo = inp.sim.officer_of(os);
            if oo.hp < crate::engine::rules::max_hp(oo) || ou.morale < 100 {
                has_wounded_or_tired = true;
            }
            if oo.level < 99 && ou.mp >= 4 {
                let clen = crate::engine::rules::castable_tactics_into(oo, ou.mp, &st.learn, &mut cbuf);
                let mut min_aoe = 255u8;
                let mut min_sup = 255u8;
                for &t in &cbuf[..clen] {
                    if (30..=35).contains(&t) {
                        min_aoe = min_aoe.min(TACTIC_MP[t as usize]);
                    } else if (21..=29).contains(&t) {
                        min_sup = min_sup.min(TACTIC_MP[t as usize]);
                    }
                }
                if min_aoe < 255 {
                    has_aoe_burner = true;
                    let casts = (ou.mp / min_aoe.max(8)) as usize;
                    if casts > max_burn_casts {
                        max_burn_casts = casts;
                    }
                }
                if min_sup < 255 {
                    has_sup_burner = true;
                    let casts = (ou.mp / min_sup.max(4)) as usize;
                    if casts > max_burn_casts {
                        max_burn_casts = casts;
                    }
                }
            }
        }
        let can_imm_burn = ctx.nearby_charging_enemies == 0
            && (has_aoe_burner || ((ctx.has_band_unit || has_sup_burner) && has_wounded_or_tired));
        let can_post_burn = has_aoe_burner || has_sup_burner;
        if can_imm_burn || can_post_burn {
            let best_any_clean = pool
                .iter()
                .filter(|c| {
                    !c.schedule.has_farm_phase()
                        && c.stats.seeds_run >= 2
                        && c.stats.wins == c.stats.seeds_run
                        && c.v_dead == 0
                })
                .min_by_key(|c| (c.stats.ally_deaths, c.stats.won_turn_sum))
                .cloned();
            if let Some(bw) = best_any_clean {
                let avg_wt = (bw.stats.won_turn_sum / bw.stats.seeds_run.max(1)) as usize;
                let base_exp = (bw.stats.funnel_exp_sum / bw.stats.seeds_run.max(1) as f32).max(0.0);
                let bw_avg_deaths = (bw.stats.ally_deaths as f32) / (bw.stats.seeds_run.max(1) as f32);
                let spare = full_horizon.saturating_sub(avg_wt + 5);
                if spare >= 3 {
                    let close_m = if bw.schedule.seq_len > 0 {
                        bw.schedule.final_mode()
                    } else {
                        bw.schedule.m1
                    };
                    let top_b = if ctx.has_band_unit {
                        spare.min(22)
                    } else {
                        spare.min(max_burn_casts.max(3)).min(22)
                    };
                    if can_imm_burn {
                        let tb_plan = generate_seed_plan_full(inp, &inp.sim, &ctx, PolicyStyle::SafeFarm, &mut sc_buf, true, 11, 0, true);
                        if !tb_plan.is_empty() {
                            let mut bursts: [usize; 4] = [0; 4];
                            let mut blen = 0usize;
                            for &cand_b in &[top_b, (top_b * 2 / 3).max(3), (top_b / 2).max(3), 3usize] {
                                let b = cand_b.min(spare);
                                if b >= 3 && !bursts[..blen].contains(&b) {
                                    bursts[blen] = b;
                                    blen += 1;
                                }
                            }
                            for &b in &bursts[..blen] {
                                let sched = PlayoutSchedule::two_phase(PlayoutMode::TacticBurn, b, close_m);
                                if pool.iter().any(|c| c.plan == tb_plan && c.schedule == sched) {
                                    continue;
                                }
                                let r0 = run_scheduled_playout(&root, Some(&tb_plan), inp, &ctx, sched, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                                if r0.won
                                    && !r0.vip_dead
                                    && (r0.won_turn as usize) + 3 <= full_horizon
                                    && (r0.ally_deaths as f32) <= bw_avg_deaths + 0.01
                                    && r0.funnel_exp > base_exp * 1.02
                                {
                                    let r1 = run_scheduled_playout(&root, Some(&tb_plan), inp, &ctx, sched, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                                    if r1.won
                                        && !r1.vip_dead
                                        && (r1.won_turn as usize) + 3 <= full_horizon
                                        && (r1.ally_deaths as f32) <= bw_avg_deaths + 0.01
                                    {
                                        let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                                            &root, &tb_plan, PolicyStyle::SafeFarm, inp, &ctx, false, true, true, false,
                                            verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                                        );
                                        if v_dead == 0 {
                                            let mut stats = PlayoutStats::new();
                                            stats.add(&r0, full_horizon);
                                            stats.add(&r1, full_horizon);
                                            pool.push(PoolCand {
                                                style: PolicyStyle::SafeFarm,
                                                flank_esc: true,
                                                schedule: sched,
                                                plan: tb_plan.clone(),
                                                stats,
                                                mc_sc,
                                                v_dead,
                                                min_vhp,
                                                exp_g,
                                                score: f64::NEG_INFINITY,
                                            });
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    // Post-combat pre-closeout TacticBurn: fight until near closeout, pause to burn wounded/tired #21/#24/#30/#33 MP, then closeout!
                    if can_post_burn && ctx.nearby_charging_enemies == 0 && spare >= 8 && avg_wt >= 4 && !bw.plan.is_empty() {
                        let sw_post = avg_wt.saturating_sub(2).max(2);
                        let pb = top_b.min(spare.saturating_sub(3)).min(12);
                        if pb >= 3 && sw_post + pb + 6 <= full_horizon {
                            let sched = PlayoutSchedule::three_phase(close_m, sw_post, PlayoutMode::TacticBurn, sw_post + pb, close_m);
                            if !pool.iter().any(|c| c.plan == bw.plan && c.schedule == sched) {
                                let r0 = run_scheduled_playout(&root, Some(&bw.plan), inp, &ctx, sched, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                                if r0.won
                                    && !r0.vip_dead
                                    && (r0.won_turn as usize) + 6 <= full_horizon
                                    && (r0.ally_deaths as f32) <= bw_avg_deaths + 0.01
                                    && r0.funnel_exp > base_exp * 1.04
                                {
                                    let r1 = run_scheduled_playout(&root, Some(&bw.plan), inp, &ctx, sched, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                                    if r1.won
                                        && !r1.vip_dead
                                        && (r1.won_turn as usize) + 6 <= full_horizon
                                        && (r1.ally_deaths as f32) <= bw_avg_deaths + 0.01
                                    {
                                        let mut stats = PlayoutStats::new();
                                        stats.add(&r0, full_horizon);
                                        stats.add(&r1, full_horizon);
                                        pool.push(PoolCand {
                                            style: bw.style,
                                            flank_esc: bw.flank_esc,
                                            schedule: sched,
                                            plan: bw.plan.clone(),
                                            stats,
                                            mc_sc: bw.mc_sc,
                                            v_dead: bw.v_dead,
                                            min_vhp: bw.min_vhp,
                                            exp_g: bw.exp_g,
                                            score: f64::NEG_INFINITY,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Pass 1C-Survive: When a survive-N-turns battle already has a 100%-clean winner,
    // test fighting cleanly for `sw` turns before switching to Phalanx / SurviveHold (or full horizon)
    // to unlock massive zero-risk EXP instead of corner-fleeing with healthy fighters!
    if inp.survive_victory_turn > 0 && full_horizon >= 2 {
        let clean_surv = pool
            .iter()
            .filter(|c| c.stats.seeds_run > 0 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0)
            .min_by_key(|c| (c.stats.ally_deaths, -((c.stats.funnel_exp_sum as i64) / (c.stats.seeds_run.max(1) as i64))))
            .cloned();
        if let Some(cs) = clean_surv {
            let base_exp = (cs.stats.funnel_exp_sum / cs.stats.seeds_run.max(1) as f32).max(0.0);
            let cs_avg_deaths = (cs.stats.ally_deaths as f32) / (cs.stats.seeds_run.max(1) as f32);
            if base_exp < 6_500.0 {
                let mut surv_chains: Vec<(PolicyStyle, bool, PlayoutSchedule, Vec<DirectAction>)> = Vec::new();
                let sw_hi = full_horizon.saturating_sub(2).max(1);
                let sw_mid = (full_horizon / 2).clamp(1, sw_hi);
                let sw_lo = (full_horizon / 4).clamp(1, sw_mid);
                for &(fst, ffl, fm, fside) in &[
                    (PolicyStyle::Phalanx, true, PlayoutMode::Phalanx, 0i8),
                    (PolicyStyle::Phalanx, true, PlayoutMode::FunnelPhalanx, 7i8),
                    (PolicyStyle::BaitSafe, true, PlayoutMode::Defense, 0i8),
                    (PolicyStyle::ChokeHold, true, PlayoutMode::ChokeHold, 0i8),
                    (PolicyStyle::Assault, false, PlayoutMode::Combat, 0i8),
                    (PolicyStyle::BossStrike, false, PlayoutMode::BossRush, 0i8),
                    (PolicyStyle::SafeFarm, true, PlayoutMode::SafeFarm, 0i8),
                ] {
                    if fst == PolicyStyle::ChokeHold && ctx.choke_coords.is_empty() {
                        continue;
                    }
                    if fst == PolicyStyle::BossStrike && (ctx.boss_slot == NONE || inp.rout_victory_only) {
                        continue;
                    }
                    let fplan = generate_seed_plan_full(inp, &inp.sim, &ctx, fst, &mut sc_buf, ffl, fside, 0, fst == PolicyStyle::SafeFarm);
                    if fplan.is_empty() {
                        continue;
                    }
                    for &sw in &[sw_lo, sw_mid, sw_hi] {
                        for &tail_m in &[PlayoutMode::SurviveHold, PlayoutMode::Phalanx] {
                            if tail_m == fm {
                                continue;
                            }
                            let sched = PlayoutSchedule::two_phase(fm, sw, tail_m);
                            if !surv_chains.iter().any(|x| x.2 == sched && x.3 == fplan) {
                                surv_chains.push((fst, ffl, sched, fplan.clone()));
                            }
                        }
                    }
                    let full_sched = PlayoutSchedule::single(fm);
                    if !surv_chains.iter().any(|x| x.2 == full_sched && x.3 == fplan) {
                        surv_chains.push((fst, ffl, full_sched, fplan.clone()));
                    }
                }
                for (style, flank_esc, schedule, plan) in surv_chains {
                    if pool.iter().any(|c| c.plan == plan && c.schedule == schedule) {
                        continue;
                    }
                    let r0 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                    let fewer_d = (r0.ally_deaths as f32) + 0.5 < cs_avg_deaths;
                    let same_or_fewer_d = (r0.ally_deaths as f32) <= cs_avg_deaths + 0.01;
                    let surv_ok = r0.won
                        && !r0.vip_dead
                        && ((same_or_fewer_d && r0.funnel_exp > base_exp * 1.10 + 90.0)
                            || (fewer_d && r0.funnel_exp >= base_exp * 0.92)
                            || ((r0.ally_deaths as f32) <= cs_avg_deaths + 1.0 && r0.funnel_exp > base_exp * 1.55 + 450.0));
                    if surv_ok {
                        let (mc_sc, v_dead, min_vhp, exp_g) = verify_multi_seed(
                            &root, &plan, style, inp, &ctx, false, flank_esc, false, false,
                            verify_turns, &seeds_7[..2], &mut sc_buf, &mut sims_run,
                        );
                        if v_dead == 0 {
                            let mut stats = PlayoutStats::new();
                            stats.add(&r0, full_horizon);
                            let r1 = run_scheduled_playout(&root, Some(&plan), inp, &ctx, schedule, full_horizon, seeds_7[1], &mut sc_buf, &mut ws, &mut sims_run);
                            stats.add(&r1, full_horizon);
                            pool.push(PoolCand { style, flank_esc, schedule, plan, stats, mc_sc, v_dead, min_vhp, exp_g, score: f64::NEG_INFINITY });
                        }
                    }
                }
            }
        }
    }

    // Score Pass 1 pool on ONE unified objective!
    let score_pool = |items: &mut [PoolCand]| {
        let any_non_esc_win = items.iter().any(|c| {
            let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
            !is_esc && c.stats.non_exit_wins > 0
        });
        let best_c_vdead = items
            .iter()
            .filter(|c| !(c.schedule.is_escape_final() || c.style == PolicyStyle::Escape))
            .map(|c| c.stats.vip_dead)
            .min()
            .unwrap_or(0);
        let mut best_win_deaths = items
            .iter()
            .filter(|c| {
                let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
                !is_esc && c.stats.seeds_run > 0 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0
            })
            .map(|c| (c.stats.ally_deaths as f64) / (c.stats.seeds_run.max(1) as f64))
            .fold(f64::INFINITY, f64::min);
        if !best_win_deaths.is_finite() {
            best_win_deaths = items
                .iter()
                .filter(|c| c.stats.seeds_run > 0 && c.stats.wins == c.stats.seeds_run && c.v_dead == 0)
                .map(|c| (c.stats.ally_deaths as f64) / (c.stats.seeds_run.max(1) as f64))
                .fold(f64::INFINITY, f64::min);
        }
        let best_win_deaths = if best_win_deaths.is_finite() { best_win_deaths } else { 0.0 };
        let sf_death_cap = (best_win_deaths + 0.45).max(0.60);
        let any_proven_safe_farm = (ctx.safe_farm_allowed || (inp.allow_farm_now && !ctx.has_victory_switches))
            && items.iter().any(|c| {
                let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
                let is_sf = c.style == PolicyStyle::SafeFarm || c.schedule.has_farm_phase();
                let avg_d = (c.stats.ally_deaths as f64) / (c.stats.seeds_run.max(1) as f64);
                !is_esc
                    && is_sf
                    && c.stats.seeds_run > 0
                    && c.stats.wins == c.stats.seeds_run
                    && avg_d <= sf_death_cap
                    && c.stats.vip_worst_hp >= 0.25
                    && c.v_dead == 0
            });
        for c in items.iter_mut() {
            let is_esc = c.schedule.is_escape_final() || c.style == PolicyStyle::Escape;
            let is_sf = c.style == PolicyStyle::SafeFarm || c.schedule.has_farm_phase();
            let is_delayed_passive = matches!(c.style, PolicyStyle::RegroupHeal | PolicyStyle::BaitSafe | PolicyStyle::ChokeHold)
                && c.schedule.is_multi_phase()
                && matches!(
                    c.schedule.final_mode(),
                    PlayoutMode::BossRush
                        | PlayoutMode::BossRushDirect
                        | PlayoutMode::SiegeBreach
                        | PlayoutMode::SupportBreach
                        | PlayoutMode::SiegePush
                        | PlayoutMode::Phalanx
                        | PlayoutMode::SupportPhalanx
                        | PlayoutMode::SafeKite
                        | PlayoutMode::FunnelPhalanx
                        | PlayoutMode::Combat
                );
            c.score = score_playout_stats(
                &c.stats,
                c.style,
                is_esc,
                is_sf,
                is_delayed_passive,
                c.v_dead,
                c.mc_sc,
                c.exp_g,
                inp,
                &ctx,
                full_horizon,
                any_non_esc_win,
                best_c_vdead,
                any_proven_safe_farm,
                best_win_deaths,
            );
        }
        items.sort_by(|a, b| b.score.total_cmp(&a.score));
    };
    score_pool(&mut pool);

    // Select top 4 diverse finalists (keep top overall + ensure strong Combat & winning SafeFarm aren't starved!)
    let mut finalists: Vec<PoolCand> = pool.iter().take(4).cloned().collect();
    if inp.preferred_victory != 1
        && !finalists
            .iter()
            .any(|c| matches!(c.style, PolicyStyle::Assault | PolicyStyle::Phalanx | PolicyStyle::BossStrike))
    {
        if let Some(c) = pool
            .iter()
            .find(|c| matches!(c.style, PolicyStyle::Assault | PolicyStyle::Phalanx | PolicyStyle::BossStrike))
        {
            finalists.push(c.clone());
        }
    }
    if (ctx.safe_farm_allowed || (inp.allow_farm_now && !ctx.has_victory_switches))
        && !finalists
            .iter()
            .any(|c| c.style == PolicyStyle::SafeFarm || c.schedule.has_farm_phase())
    {
        if let Some(sf) = pool.iter().find(|c| {
            (c.style == PolicyStyle::SafeFarm || c.schedule.has_farm_phase())
                && c.stats.wins == c.stats.seeds_run
                && c.v_dead == 0
        }) {
            finalists.push(sf.clone());
        }
    }
    if (ctx.total_team_hp_items == 0 || (!ctx.has_band_unit && !ctx.has_area_heal))
        && !ctx.all_rec_coords.is_empty()
        && !finalists
            .iter()
            .any(|c| c.schedule.m1 == PlayoutMode::RecShuttleFarm || c.schedule.m2 == PlayoutMode::RecShuttleFarm)
    {
        if let Some(rs) = pool.iter().find(|c| {
            (c.schedule.m1 == PlayoutMode::RecShuttleFarm || c.schedule.m2 == PlayoutMode::RecShuttleFarm)
                && c.stats.seeds_run > 0
                && c.stats.wins == c.stats.seeds_run
                && c.v_dead == 0
        }) {
            finalists.push(rs.clone());
        }
    }

    if ctx.escape_reachable
        && !inp.escape_coords.is_empty()
        && !finalists.iter().any(|c| c.style == PolicyStyle::Escape)
    {
        if let Some(ec) = pool.iter().find(|c| c.style == PolicyStyle::Escape) {
            finalists.push(ec.clone());
        }
    }

    // =========================================================================
    // PASS 2: Unit-Level Coordinate Ascent (Pillar 3 Adaptive Crisis Deep Search!)
    // - Safe/winning turns keep fast lean budget (2 seeds, 1-2 rounds, top 2 finalists).
    // - Crisis turns (0% wins, VIP death, VIP < 50% HP, or >= 1.5 ally deaths/seed) ESCALATE
    //   depth, style diversity (top 3 distinct styles), and MC seed count (3 seeds) instead of shrinking!
    // =========================================================================
    let best_p1_wins = finalists.iter().map(|f| f.stats.wins).max().unwrap_or(0);
    let has_escape_option = ctx.escape_reachable && !inp.escape_coords.is_empty();
    // Trigger Adaptive Combat Crisis Deep Search strictly on non-exit 0%-win crisis plateaus:
    // NEVER force-inject passive RegroupHeal (already filtered by score_pool!) — only escalate
    // search depth & MC seeds on score_pool's top approved finalists (fixing the inverted shrink bug!).
    let is_crisis = best_p1_wins == 0 && !has_escape_option;

    let ca_seeds: &[u32] = if is_crisis { &seeds_7[..3] } else { &seeds_7[..2] };
    let ca_rounds = if is_crisis {
        2
    } else if best_p1_wins == 0 {
        1
    } else if ctx.tracked_ours.len() <= 8 {
        2
    } else {
        1
    };
    let top_n = if best_p1_wins == 0 && !is_crisis && !has_escape_option {
        finalists.len().min(1)
    } else {
        finalists.len().min(2)
    };
    let eval_ca_seeds = if is_crisis { 3usize } else { 2usize };
    let mut ca_additions: Vec<PoolCand> = Vec::new();
    for i in 0..top_n {
        let base = &finalists[i];
        if base.schedule.mode_at(0) == PlayoutMode::RecShuttleFarm
            && base.stats.wins == base.stats.seeds_run
            && base.stats.vip_dead == 0
        {
            continue;
        }
        let is_esc = base.schedule.is_escape_final() || base.style == PolicyStyle::Escape;
        let is_farm = (base.style == PolicyStyle::SafeFarm || base.schedule.has_farm_phase()) && !is_esc;
        let is_br = base.style == PolicyStyle::BossStrike;
        let improved = run_coordinate_ascent(
            &root,
            &base.plan,
            base.style,
            base.schedule,
            inp,
            &ctx,
            is_esc,
            base.flank_esc,
            is_farm,
            is_br,
            ca_seeds,
            ca_rounds,
            &mut sc_buf,
            &mut ws,
            &mut sims_run,
        );
        if !finalists.iter().any(|f| f.plan == improved) && !ca_additions.iter().any(|f| f.plan == improved) {
            let mut stats = PlayoutStats::new();
            for &sd in &seeds_7[..eval_ca_seeds] {
                let r = run_scheduled_playout(&root, Some(&improved), inp, &ctx, base.schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                stats.add(&r, full_horizon);
            }
            ca_additions.push(PoolCand {
                style: base.style,
                flank_esc: base.flank_esc,
                schedule: base.schedule,
                plan: improved,
                stats,
                mc_sc: 0.0,
                v_dead: 0,
                min_vhp: 1.0,
                exp_g: 0,
                score: f64::NEG_INFINITY,
            });
        }
    }
    finalists.extend(ca_additions);

    // =========================================================================
    // PASS 2B: Full-Horizon Depth-1 Multi-Unit Branching on 0%-Win Crisis Plateaus!
    // When Pass 1+2 still has 0% wins on full playout:
    //   - On exit-capable maps, branch [0, Escape] with VIP + primary actor (preserving clean Escape focus).
    //   - On non-exit combat crisis maps, branch [0, best alternate combat finalist] with up to 3 key actors:
    //     VIP + primary hitter/SpecialWin runner + primary healer/2nd hitter!
    // =========================================================================
    let best_p2_wins = finalists.iter().map(|f| f.stats.wins).max().unwrap_or(0);
    let need_p2b = best_p2_wins == 0;
    if need_p2b && ctx.leader_slot != NONE && !finalists.is_empty() && full_horizon >= 4 {
        let vip_slot = ctx.leader_slot;
        let mut branch_bases: Vec<usize> = vec![0];
        if has_escape_option {
            if let Some(ei) = finalists.iter().position(|f| f.style == PolicyStyle::Escape) {
                if ei != 0 {
                    branch_bases.push(ei);
                }
            }
        } else if branch_bases.len() < 2 {
            let base_style = finalists[0].style;
            if let Some(di) = finalists
                .iter()
                .enumerate()
                .find(|(idx, f)| {
                    *idx != 0
                        && f.style != base_style
                        && f.style != PolicyStyle::RegroupHeal
                        && f.style != PolicyStyle::SafeFarm
                })
                .map(|(idx, _)| idx)
            {
                branch_bases.push(di);
            }
        }
        let mut fh_additions: Vec<PoolCand> = Vec::new();
        let mut grid_buf = vec![NONE; st.width * st.height];
        for bi in branch_bases {
            let base = finalists[bi].clone();
            let is_esc = base.schedule.is_escape_final() || base.style == PolicyStyle::Escape;
            let plan_slots: Vec<u8> = base.plan.iter().map(|a| a.slot).collect();
            let maps = build_search_maps(inp, &root.sim, &ctx, base.style, &plan_slots, is_esc, base.flank_esc);

            // Pick VIP + primary hitter/SpecialWin runner (+ primary healer/2nd hitter on non-exit combat crisis!)
            let mut key_actors: Vec<(u8, usize)> = Vec::with_capacity(3);
            if base.plan.iter().any(|a| a.slot == vip_slot) {
                key_actors.push((vip_slot, if is_crisis { 6 } else { 5 }));
            }
            let nonvip_key = base
                .plan
                .iter()
                .map(|a| a.slot)
                .filter(|&s| s != vip_slot)
                .max_by_key(|&s| {
                    let is_sr = ((maps.spec.special_runner_mask >> s) & 1) != 0;
                    let o = root.sim.officer_of(s);
                    let is_sup = o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY;
                    (is_sr as i32) * 100_000 + if is_sup { 0 } else { (o.force as i32) * 100 + o.hp as i32 }
                });
            if let Some(k1) = nonvip_key {
                key_actors.push((k1, 4));
            }
            if is_crisis {
                let healer_or_second = base
                    .plan
                    .iter()
                    .map(|a| a.slot)
                    .filter(|&s| s != vip_slot && Some(s) != nonvip_key)
                    .max_by_key(|&s| {
                        let o = root.sim.officer_of(s);
                        let u = &root.sim.units[s as usize];
                        let is_healer = o.cls == CLASS_SUPPLY || o.cls == CLASS_BAND || o.cls == 15;
                        let heal_score = if is_healer && u.mp >= 4 { 50_000 + (o.intel as i32) * 100 } else { 0 };
                        heal_score + (o.force as i32) * 100 + o.hp as i32
                    });
                if let Some(k2) = healer_or_second {
                    key_actors.push((k2, 3));
                }
            }

            let base_alive_avg = (base.stats.vip_alive_turns_sum as f32) / (base.stats.seeds_run.max(1) as f32);
            let base_esc_avg = (base.stats.esc_dist_sum as f32) / (base.stats.seeds_run.max(1) as f32);
            let mut best_branch: Option<(f32, Vec<DirectAction>, PlayoutResult)> = None;

            for (actor_slot, max_alts) in key_actors {
                let Some(act_idx) = base.plan.iter().position(|a| a.slot == actor_slot) else {
                    continue;
                };
                let amt = root.sim.move_type_of(&root.sim.units[actor_slot as usize]);
                let a_uctx = UnitGenCtx {
                    goal_dist: maps.goal_maps[amt].as_deref(),
                    rec_dist: maps.rec_maps[amt].as_deref(),
                    switch_dist: maps.spec.switch_dists[actor_slot as usize].as_deref(),
                    switch_target: maps.spec.switch_targets[actor_slot as usize],
                    switch_is_victory: maps.spec.switch_is_victory[actor_slot as usize],
                    special_runner_mask: maps.spec.special_runner_mask,
                    direct_sprint: !base.flank_esc,
                    support_safe: matches!(base.schedule.mode_at(0), PlayoutMode::SupportPhalanx | PlayoutMode::SupportBreach),
                    specialist_mode: match base.schedule.mode_at(0) {
                        PlayoutMode::BossRushDirect => 1,
                        PlayoutMode::SiegePush => 2,
                        PlayoutMode::SafeKite => 3,
                        PlayoutMode::FunnelPhalanx => 4,
                        PlayoutMode::SafeBossCorridor => 5,
                        PlayoutMode::EscapeRearguard => 6,
                        PlayoutMode::FortressHold => 7,
                        PlayoutMode::TacticBurn => 8,
                        _ => 0,
                    },
                    spare_sandbag: base.schedule.has_farm_phase(),
                    sb_backup_confuse_mask: 0,
                    escort_center: maps.escort_center,
                    vip_pos: maps.vip_pos,
                    vip_hp_ratio: maps.vip_hp_ratio,
                    vip_front_dist: maps.vip_front_dist,
                    bait_slot: NONE,
                    focus_slot: maps.focus_slot,
                    vip_threateners: &maps.role_plan.vip_pursuers,
                    role_plan: &maps.role_plan,
                    sim_turn_offset: 0,
                };
                let is_v = actor_slot == vip_slot;
                let raw_cands = generate_unit_candidates(inp, &root.sim, &ctx, &maps.tm, base.style, actor_slot, &a_uctx, &mut grid_buf, if is_v { 11 } else { 7 });
                let mut alts: Vec<DirectAction> = Vec::with_capacity(max_alts);
                if is_v {
                    for c in raw_cands.into_iter().rev() {
                        if c.action != base.plan[act_idx] && !alts.contains(&c.action) {
                            alts.push(c.action);
                            if alts.len() >= max_alts {
                                break;
                            }
                        }
                    }
                } else {
                    for c in raw_cands {
                        if c.action != base.plan[act_idx] && !alts.contains(&c.action) {
                            alts.push(c.action);
                            if alts.len() >= max_alts {
                                break;
                            }
                        }
                    }
                }
                for alt_act in alts {
                    let mut trial = base.plan.clone();
                    trial[act_idx] = alt_act;
                    let Some(ordered) = resolve_execution_order(st, &root.sim, &trial) else {
                        continue;
                    };
                    if finalists.iter().any(|f| f.plan == ordered) || fh_additions.iter().any(|f| f.plan == ordered) {
                        continue;
                    }
                    let r0 = run_scheduled_playout(&root, Some(&ordered), inp, &ctx, base.schedule, full_horizon, seeds_7[0], &mut sc_buf, &mut ws, &mut sims_run);
                    let alive0 = if r0.vip_dead { r0.vip_dead_turn as f32 } else { full_horizon as f32 };
                    let esc0 = (r0.final_escape_dist.min(500)) as f32;
                    let is_breakthrough = r0.won
                        || (if is_esc {
                            (alive0 >= base_alive_avg + 3.0 && (r0.max_escape_progress > 0 || esc0 <= base_esc_avg))
                                || (!r0.vip_dead && esc0 + 3.0 <= base_esc_avg)
                                || (alive0 >= base_alive_avg && esc0 + 4.0 <= base_esc_avg)
                        } else {
                            alive0 >= base_alive_avg + 3.0
                        });
                    if is_breakthrough {
                        let rank = if r0.won { 1_000_000.0 } else { 0.0 }
                            + alive0 * 2_000.0
                            - if is_esc { esc0 * 800.0 } else { r0.enemy_hp_ratio * 25_000.0 };
                        if best_branch.as_ref().map_or(true, |b| rank > b.0) {
                            best_branch = Some((rank, ordered, r0));
                        }
                    }
                }
            }
            if let Some((_, best_plan, r0)) = best_branch {
                let mut stats = PlayoutStats::new();
                stats.add(&r0, full_horizon);
                for &sd in &seeds_7[1..3] {
                    let rn = run_scheduled_playout(&root, Some(&best_plan), inp, &ctx, base.schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                    stats.add(&rn, full_horizon);
                }
                fh_additions.push(PoolCand {
                    style: base.style,
                    flank_esc: base.flank_esc,
                    schedule: base.schedule,
                    plan: best_plan,
                    stats,
                    mc_sc: 0.0,
                    v_dead: 0,
                    min_vhp: 1.0,
                    exp_g: 0,
                    score: f64::NEG_INFINITY,
                });
            }
        }
        finalists.extend(fh_additions);
    }

    // =========================================================================
    // PASS 3: 5-to-7 Seed TRUE Full-Battle Verification + 7-to-11 Seed Crit Safety!
    // =========================================================================
    let base_playout_seeds = 5usize;
    for f in &mut finalists {
        let is_esc = f.schedule.is_escape_final() || f.style == PolicyStyle::Escape;
        let is_farm = (f.style == PolicyStyle::SafeFarm || f.schedule.has_farm_phase()) && !is_esc;
        let is_br = f.style == PolicyStyle::BossStrike;
        let vt = 1usize;
        let (mut mc_sc, mut v_dead, min_vhp, mut exp_g) = verify_multi_seed(
            &root,
            &f.plan,
            f.style,
            inp,
            &ctx,
            is_esc,
            f.flank_esc,
            is_farm,
            is_br,
            vt,
            &seeds_7,
            &mut sc_buf,
            &mut sims_run,
        );
        if v_dead == 0 && min_vhp < 0.45 {
            let res11 = verify_multi_seed(
                &root,
                &f.plan,
                f.style,
                inp,
                &ctx,
                is_esc,
                f.flank_esc,
                is_farm,
                is_br,
                vt,
                &seeds_11,
                &mut sc_buf,
                &mut sims_run,
            );
            mc_sc = res11.0;
            v_dead = res11.1;
            exp_g = res11.3;
        }
        f.mc_sc = mc_sc;
        f.v_dead = v_dead;
        f.min_vhp = min_vhp;
        f.exp_g = exp_g;
        if crate::planner::nnue::IS_TRAINED && f.stats.nnue_cnt == 0 {
            let post_node = step_full_turn(&root, &f.plan, inp, &ctx, &mut sc_buf, seeds_7[0]);
            if post_node.won_turn == 0 && post_node.vip_dead_turn == 0 {
                let nv = crate::planner::nnue::evaluate_state_multi(&post_node, inp, &ctx);
                f.stats.add_nnue(nv);
            }
        }

        // Extend already-run 2..3 full-battle seeds -> 5 full-battle seeds (ZERO wasted duplicate seeds!)
        let start_s = (f.stats.seeds_run as usize).min(base_playout_seeds);
        for &sd in &seeds_7[start_s..base_playout_seeds] {
            let r = run_scheduled_playout(&root, Some(&f.plan), inp, &ctx, f.schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
            f.stats.add(&r, full_horizon);
        }
    }
    score_pool(&mut finalists);

    // Statistical Tie-Breaker Upgrade: if crisis turn, close wins, or risky VIP, extend top 2-3 finalists from 5 -> 7 seeds!
    if finalists.len() >= 2 {
        let close_wins = finalists[0].stats.wins.abs_diff(finalists[1].stats.wins) <= 1;
        let risky_vip = finalists[0].min_vhp < 0.45 || finalists[0].stats.vip_dead > 0;
        if is_crisis || close_wins || risky_vip {
            let tie_k = if is_crisis { finalists.len().min(3) } else { 2 };
            for k in 0..tie_k {
                let f = &mut finalists[k];
                let start_s = (f.stats.seeds_run as usize).max(base_playout_seeds);
                for &sd in &seeds_7[start_s..] {
                    let r = run_scheduled_playout(&root, Some(&f.plan), inp, &ctx, f.schedule, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run);
                    f.stats.add(&r, full_horizon);
                }
            }
            score_pool(&mut finalists);
        }
    }

    let winner = finalists.swap_remove(0);
    let win_style = winner.style;
    let win_flank_esc = winner.flank_esc;
    let escape_committed = winner.schedule.is_escape_final() || win_style == PolicyStyle::Escape;
    let boss_rush = win_style == PolicyStyle::BossStrike || winner.schedule.mode_at(0) == PlayoutMode::BossRush;
    let mut win_actions = winner.plan;
    let mut best_final_sc = winner.mc_sc;
    let mut best_v_dead = winner.v_dead;
    let mut best_exp = winner.exp_g;
    let mut best_win_pct = winner.stats.win_pct();
    PREV_PLAN_CACHE.with(|cell| {
        if winner.stats.wins > 0 {
            cell.borrow_mut()[cache_slot] = Some(CachedTurnPlan {
                key: battle_key,
                turn: inp.turn,
                schedule: winner.schedule,
            });
        } else {
            cell.borrow_mut()[cache_slot] = None;
        }
    });

    // =========================================================================
    // STAGE 3B: Emergency Joint 2-Unit VIP Rescue (runs ONLY if winner still dies on Turn 1-2!)
    // =========================================================================
    if best_v_dead > 0 && ctx.leader_slot != NONE {
        let vip_slot = ctx.leader_slot;
        if let Some(vip_pos_idx) = win_actions.iter().position(|a| a.slot == vip_slot) {
            let is_farm = win_style == PolicyStyle::SafeFarm && !escape_committed;
            let plan_slots: Vec<u8> = win_actions.iter().map(|a| a.slot).collect();
            let rescue_style = if escape_committed { PolicyStyle::Escape } else { PolicyStyle::RegroupHeal };
            let maps = build_search_maps(inp, &root.sim, &ctx, rescue_style, &plan_slots, escape_committed, win_flank_esc);
            let lu = &root.sim.units[vip_slot as usize];
            let vmt = root.sim.move_type_of(lu);
            let mut grid_buf = vec![NONE; st.width * st.height];

            let mut fail_seeds: Vec<u32> = Vec::with_capacity(3);
            for &sd in &seeds_7 {
                let (_, lf) = eval_plan_lookahead(
                    &root,
                    &win_actions,
                    win_style,
                    inp,
                    &ctx,
                    escape_committed,
                    win_flank_esc,
                    is_farm,
                    boss_rush,
                    1,
                    sd,
                    &mut sc_buf,
                    &mut sims_run,
                );
                if lf.vip_dead_turn > 0 {
                    fail_seeds.push(sd);
                    if fail_seeds.len() >= 3 {
                        break;
                    }
                }
            }
            if fail_seeds.is_empty() {
                fail_seeds.push(seeds_7[0]);
            }

            let mut vip_emerg: Vec<DirectAction> = Vec::with_capacity(20);
            let v_uctx = UnitGenCtx {
                goal_dist: maps.goal_maps[vmt].as_deref(),
                rec_dist: maps.rec_maps[vmt].as_deref(),
                switch_dist: None,
                switch_target: None,
                switch_is_victory: false,
                special_runner_mask: 0,
                direct_sprint: !win_flank_esc,
                support_safe: false,
                specialist_mode: 0,
                spare_sandbag: false,
                sb_backup_confuse_mask: 0,
                escort_center: maps.escort_center,
                vip_pos: maps.vip_pos,
                vip_hp_ratio: maps.vip_hp_ratio,
                vip_front_dist: 0xffff,
                bait_slot: NONE,
                focus_slot: maps.role_plan.vip_pursuers.first().copied().unwrap_or(NONE),
                vip_threateners: &maps.role_plan.vip_pursuers,
                role_plan: &maps.role_plan,
                sim_turn_offset: 0,
            };
            for &st_style in &[PolicyStyle::RegroupHeal, if escape_committed { PolicyStyle::Escape } else { PolicyStyle::SurviveHold }] {
                for c in generate_unit_candidates(inp, &root.sim, &ctx, &maps.tm, st_style, vip_slot, &v_uctx, &mut grid_buf, 10) {
                    if !vip_emerg.contains(&c.action) {
                        vip_emerg.push(c.action);
                    }
                }
            }
            let _ = reachable_tiles(st, &root.sim, vip_slot, &mut grid_buf);
            let mut vacate_tiles: Vec<(f32, usize, usize, u8)> = Vec::new();
            for y in 0..st.height {
                for x in 0..st.width {
                    let idx = y * st.width + x;
                    if grid_buf[idx] == NONE {
                        continue;
                    }
                    let occ = root.sim.unit_at[idx];
                    if occ != NONE && occ != vip_slot && side_of(occ) && plan_slots.contains(&occ) {
                        let (dmg, _, atk_c) = estimate_cell_damage(st, &root.sim, &maps.tm, vip_slot, x, y, NONE);
                        let tdef = terrain_defence(root.sim.terrain_idx(st, idx)) as f32;
                        vacate_tiles.push((-(dmg as f32) - (atk_c as f32) * 600.0 + tdef * 12.0, x, y, occ));
                    }
                }
            }
            vacate_tiles.sort_by(|a, b| b.0.total_cmp(&a.0));
            for &(_, vx, vy, _) in vacate_tiles.iter().take(4) {
                let act = DirectAction { slot: vip_slot, dest_x: vx as u8, dest_y: vy as u8, kind: DirectKind::Wait, id: 0, target: NONE };
                if !vip_emerg.contains(&act) {
                    vip_emerg.push(act);
                }
            }

            let mut helpers: Vec<(i32, u8)> = Vec::new();
            for &s in &plan_slots {
                if s == vip_slot {
                    continue;
                }
                let hu = &root.sim.units[s as usize];
                let d_vip = manhattan(hu.x as usize, hu.y as usize, lu.x as usize, lu.y as usize) as i32;
                let occ_vac = vacate_tiles.iter().take(4).any(|&(_, _, _, oc)| oc == s);
                let ho = root.sim.officer_of(s);
                let is_hl = ho.cls == CLASS_BAND || ho.cls == CLASS_SUPPLY || ho.cls == CLASS_SORCERER;
                helpers.push((d_vip - if occ_vac { 10 } else { 0 } - if is_hl { 3 } else { 0 }, s));
            }
            helpers.sort_by_key(|x| x.0);
            let top_helpers: Vec<u8> = helpers.into_iter().take(6).map(|x| x.1).collect();
            let killer_focus = maps.role_plan.vip_pursuers.first().copied().unwrap_or(maps.focus_slot);

            let mut helper_cands: Vec<(u8, Vec<DirectAction>)> = Vec::with_capacity(top_helpers.len());
            for &hs in &top_helpers {
                let hmt = root.sim.move_type_of(&root.sim.units[hs as usize]);
                let h_uctx = UnitGenCtx {
                    goal_dist: maps.goal_maps[hmt].as_deref(),
                    rec_dist: None,
                    switch_dist: None,
                    switch_target: None,
                    switch_is_victory: false,
                    special_runner_mask: 0,
                    direct_sprint: !win_flank_esc,
                    support_safe: false,
                    specialist_mode: 0,
                    spare_sandbag: false,
                    sb_backup_confuse_mask: 0,
                    escort_center: maps.escort_center,
                    vip_pos: maps.vip_pos,
                    vip_hp_ratio: maps.vip_hp_ratio,
                    vip_front_dist: 0xffff,
                    bait_slot: NONE,
                    focus_slot: killer_focus,
                    vip_threateners: &maps.role_plan.vip_pursuers,
                    role_plan: &maps.role_plan,
                    sim_turn_offset: 0,
                };
                let mut acts: Vec<DirectAction> = Vec::with_capacity(8);
                for &hst in &[if escape_committed { PolicyStyle::Escape } else { PolicyStyle::Assault }, PolicyStyle::RegroupHeal] {
                    for c in generate_unit_candidates(inp, &root.sim, &ctx, &maps.tm, hst, hs, &h_uctx, &mut grid_buf, 5) {
                        if !acts.contains(&c.action) {
                            acts.push(c.action);
                        }
                    }
                }
                acts.truncate(7);
                helper_cands.push((hs, acts));
            }

            let try_rescue_candidate = |trial: &[DirectAction],
                                        win_actions: &mut Vec<DirectAction>,
                                        best_v_dead: &mut u32,
                                        best_final_sc: &mut f64,
                                        best_exp: &mut i32,
                                        best_win_pct: &mut u8,
                                        sc_buf: &mut AiScratch,
                                        sims_run: &mut u32|
             -> bool {
                let Some(ordered) = resolve_execution_order(st, &root.sim, trial) else {
                    return false;
                };
                let mut f_dead = 0u32;
                for &fsd in &fail_seeds {
                    let (_, lf) = eval_plan_lookahead(
                        &root,
                        &ordered,
                        win_style,
                        inp,
                        &ctx,
                        escape_committed,
                        win_flank_esc,
                        is_farm,
                        boss_rush,
                        1,
                        fsd,
                        sc_buf,
                        sims_run,
                    );
                    if lf.vip_dead_turn > 0 {
                        f_dead += 1;
                    }
                }
                if f_dead >= fail_seeds.len() as u32 {
                    return false;
                }
                let (mc_sc, v_dead, _, exp_g) = verify_multi_seed(
                    &root,
                    &ordered,
                    win_style,
                    inp,
                    &ctx,
                    escape_committed,
                    win_flank_esc,
                    is_farm,
                    boss_rush,
                    1,
                    &seeds_7,
                    sc_buf,
                    sims_run,
                );
                if v_dead < *best_v_dead || (v_dead == *best_v_dead && mc_sc > *best_final_sc + 500.0) {
                    *win_actions = ordered;
                    *best_v_dead = v_dead;
                    *best_final_sc = mc_sc;
                    *best_exp = exp_g;
                    if v_dead == 0 {
                        *best_win_pct = (*best_win_pct).max(15);
                    }
                    return v_dead == 0;
                }
                false
            };

            let mut rescued_zero = false;
            for &vc in vip_emerg.iter().take(12) {
                if vc == win_actions[vip_pos_idx] {
                    continue;
                }
                let mut trial = win_actions.clone();
                trial[vip_pos_idx] = vc;
                if try_rescue_candidate(&trial, &mut win_actions, &mut best_v_dead, &mut best_final_sc, &mut best_exp, &mut best_win_pct, &mut sc_buf, &mut sims_run) {
                    rescued_zero = true;
                    break;
                }
            }
            if !rescued_zero {
                let mut budget = 75usize;
                'joint_vh: for &vc in vip_emerg.iter().take(8) {
                    let occ = root.sim.unit_at[vc.dest_y as usize * st.width + vc.dest_x as usize];
                    let needs_vacate = occ != NONE && occ != vip_slot && side_of(occ);
                    for (hs, h_acts) in &helper_cands {
                        if needs_vacate && *hs != occ {
                            continue;
                        }
                        let Some(h_pos) = win_actions.iter().position(|a| a.slot == *hs) else {
                            continue;
                        };
                        for &hc in h_acts.iter().take(5) {
                            if hc == win_actions[h_pos] && vc == win_actions[vip_pos_idx] {
                                continue;
                            }
                            if needs_vacate && hc.dest_x == vc.dest_x && hc.dest_y == vc.dest_y {
                                continue;
                            }
                            if budget == 0 {
                                break 'joint_vh;
                            }
                            budget -= 1;
                            let mut trial = win_actions.clone();
                            trial[vip_pos_idx] = vc;
                            trial[h_pos] = hc;
                            if try_rescue_candidate(&trial, &mut win_actions, &mut best_v_dead, &mut best_final_sc, &mut best_exp, &mut best_win_pct, &mut sc_buf, &mut sims_run) {
                                rescued_zero = true;
                                break 'joint_vh;
                            }
                        }
                    }
                }
            }
            if !rescued_zero && killer_focus != NONE && helper_cands.len() >= 2 {
                let mut hitters: Vec<(u8, DirectAction)> = Vec::new();
                for (hs, h_acts) in &helper_cands {
                    if let Some(hit) = h_acts.iter().find(|a| {
                        (a.kind == DirectKind::Attack || a.kind == DirectKind::Tactic) && a.target == killer_focus
                    }) {
                        hitters.push((*hs, *hit));
                    }
                }
                'joint_ff: for i in 0..hitters.len() {
                    for j in (i + 1)..hitters.len() {
                        let (s1, a1) = hitters[i];
                        let (s2, a2) = hitters[j];
                        let (Some(p1), Some(p2)) = (
                            win_actions.iter().position(|a| a.slot == s1),
                            win_actions.iter().position(|a| a.slot == s2),
                        ) else {
                            continue;
                        };
                        let mut trial = win_actions.clone();
                        trial[p1] = a1;
                        trial[p2] = a2;
                        if try_rescue_candidate(&trial, &mut win_actions, &mut best_v_dead, &mut best_final_sc, &mut best_exp, &mut best_win_pct, &mut sc_buf, &mut sims_run) {
                            break 'joint_ff;
                        }
                    }
                }
            }
        }
    }

    let win_actions = crate::planner::context::defer_battle_ending_actions(inp, &inp.sim, &ctx, &win_actions);

    let phase = match win_style {
        PolicyStyle::Escape => PhaseKind::Escape,
        PolicyStyle::SafeFarm => PhaseKind::Farm,
        PolicyStyle::BossStrike => PhaseKind::Finish,
        _ => PhaseKind::Combat,
    };
    let macro_dir = if escape_committed {
        MacroDirective::Escape
    } else if boss_rush {
        MacroDirective::BossRush
    } else {
        MacroDirective::Combat
    };

    PlannerOutput {
        actions: win_actions,
        phase,
        macro_dir,
        style: win_style,
        sandbag_slot: if phase == PhaseKind::Farm { ctx.sandbag_slot } else { NONE },
        expected_exp: best_exp,
        win_rate_pct: best_win_pct,
        sims_run,
    }
}
