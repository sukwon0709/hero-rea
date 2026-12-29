//! Full-Strength Full-Battle Playout Engine (up to 50 turns to battle end!)
//! Uses 100% EXACT MAIN.EXE physics (`apply_player_action_and_events` + `finish_turn_after_player`),
//! including real MAP_CHIP terrain overrides, real ambush enemy spawns, scheduled turn reinforcements,
//! duels/defections, and escape exits — AND uses our FULL-STRENGTH `generate_seed_plan_with_escape`
//! (`SquadRolePlan`, fort-buster, tactic books, Band MP aura, VIP rear anchor, anti-corner-trap,
//! 0-item fortress shuttle, zipper escape) so playouts have ZERO weak-policy bias!

use crate::engine::ai::AiScratch;
use crate::engine::rules::{max_hp, Rng};
use crate::engine::types::*;
use crate::planner::candidates::generate_seed_plan_with_escape;
use crate::planner::context::*;
use crate::planner::sim::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlayoutMode {
    Combat,
    Defense,
    ChokeHold,
    BossRush,
    EscapeFlank,
    EscapeDirect,
    FightThenEscape,
    Regroup,
}

#[derive(Clone, Debug)]
pub struct PlayoutResult {
    pub won: bool,
    pub won_by_early_exit: bool,
    pub vip_dead: bool,
    pub vip_dead_turn: u8,
    pub won_turn: u8,
    pub turns_played: u8,
    pub ally_deaths: u32,
    pub enemies_left: usize,
    pub enemy_hp_ratio: f32,
    pub ally_hp_ratio: f32,
    pub vip_min_hp_ratio: f32,
    pub weighted_exp: f32,
    pub max_escape_progress: i32,
    pub final_escape_dist: u16,
    pub items_used: u16,
    pub switch_activated: bool,
    pub duel_triggered: bool,
}

/// Reusable workspace preserved for future caching across playouts.
pub struct PlayoutWorkspace {
    pub _cells: usize,
}

impl PlayoutWorkspace {
    pub fn new(cells: usize) -> Self {
        Self { _cells: cells }
    }
}

/// Runs a FULL-STRENGTH full-battle playout from `start_state` for up to `max_turns` (up to 50 turns!)
/// using 100% exact MAIN.EXE turn stepping and full-strength `generate_seed_plan_with_escape`.
/// If `first_turn_actions` is `Some(acts)`, executes those exact Turn-1 actions on step 0 and
/// full-strength adaptive closed-loop play on turns 1..max_turns.
#[allow(clippy::too_many_arguments)]
pub fn run_full_battle_playout_with_state(
    start_state: &RolloutState,
    first_turn_actions: Option<&[DirectAction]>,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    mode: PlayoutMode,
    max_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    _ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> (PlayoutResult, RolloutState) {
    let st = &inp.st;
    let mut state = start_state.clone();

    let mut spawned = [false; 64];
    let mut max_esc_prog = state.escape_progress;
    let mut turns_played = 0u8;

    for step in 0..max_turns {
        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }

        // Inject exact scheduled turn reinforcements
        let sim_turn_1 = (inp.turn as usize) + 1 + (state.depth as usize);
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(st, &mut state.sim, rein);
            }
        }

        // Count actable allies, alive enemies, and active charging enemies
        let mut our_len = 0usize;
        for s in 0..PLAYER_SLOTS {
            if st.is_controllable(s as u8) && state.sim.units[s].status == status::FIELD {
                our_len += 1;
            }
        }
        let mut foe_len = 0usize;
        let mut charging_enemies = 0usize;
        for s in PLAYER_SLOTS..UNIT_SLOTS {
            let eu = &state.sim.units[s];
            if eu.status == status::FIELD {
                foe_len += 1;
                if eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT && (eu.flags & unit_flag::CONFUSED) == 0 {
                    charging_enemies += 1;
                }
            }
        }
        if our_len == 0 || foe_len == 0 {
            break;
        }

        let pre_bhp = if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            state.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };

        state.sim.rng = Rng::new(seed.wrapping_add(((step + 1) as u32) * 733));
        state.depth = state.depth.saturating_add(1);
        turns_played = turns_played.saturating_add(1);

        if step == 0 {
            if let Some(acts) = first_turn_actions {
                for act in acts {
                    if apply_player_action_and_events(&mut state, act, inp, ctx, sc_buf) {
                        break;
                    }
                }
                finish_turn_after_player(&mut state, pre_bhp, inp, ctx, sc_buf, false);
                *sims_run += 1;
                if state.won_turn > 0 || state.vip_dead_turn > 0 {
                    break;
                }
                continue;
            }
        }

        // Adaptive closed-loop style selection matching the exact live state!
        let rem_left = (ctx.rem_turns - (state.depth as i32) + 1).max(1);
        let vip_hp_r = if ctx.leader_slot != NONE && state.sim.units[ctx.leader_slot as usize].status == status::FIELD {
            let lo = state.sim.officer_of(ctx.leader_slot);
            (lo.hp as f32) / (max_hp(lo).max(1) as f32)
        } else {
            1.0
        };

        let (style, flank_esc) = match mode {
            PlayoutMode::EscapeFlank => (PolicyStyle::Escape, true),
            PlayoutMode::EscapeDirect => (PolicyStyle::Escape, false),
            PlayoutMode::FightThenEscape => {
                if step < 2 {
                    (PolicyStyle::Phalanx, true)
                } else {
                    (PolicyStyle::Escape, true)
                }
            }
            PlayoutMode::BossRush => {
                if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                    (PolicyStyle::BossStrike, true)
                } else {
                    (PolicyStyle::Assault, true)
                }
            }
            PlayoutMode::Defense => {
                if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 3 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if charging_enemies == 0 {
                    (PolicyStyle::Assault, true)
                } else if charging_enemies >= our_len + 3 {
                    (PolicyStyle::BaitSafe, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::ChokeHold => {
                if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 3 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if charging_enemies == 0 {
                    (PolicyStyle::Assault, true)
                } else if !ctx.choke_coords.is_empty() && charging_enemies >= 3 && step < 5 {
                    (PolicyStyle::ChokeHold, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::Regroup => {
                let mut still_split = false;
                if step < 5
                    && charging_enemies >= 2
                    && ctx.leader_slot != NONE
                    && state.sim.units[ctx.leader_slot as usize].status == status::FIELD
                {
                    let lu = &state.sim.units[ctx.leader_slot as usize];
                    let mut sum_d = 0usize;
                    let mut cnt = 0usize;
                    for s in 0..PLAYER_SLOTS {
                        if st.is_controllable(s as u8) && s as u8 != ctx.leader_slot && state.sim.units[s].status == status::FIELD {
                            let u = &state.sim.units[s];
                            sum_d += manhattan(u.x as usize, u.y as usize, lu.x as usize, lu.y as usize);
                            cnt += 1;
                        }
                    }
                    if cnt > 0 && (sum_d / cnt) >= 7 {
                        still_split = true;
                    }
                }
                if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if still_split {
                    (PolicyStyle::RegroupVip, true)
                } else if charging_enemies == 0 {
                    (PolicyStyle::Assault, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::Combat => {
                if vip_hp_r < 0.54 {
                    (PolicyStyle::RegroupHeal, true)
                } else if ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 3 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if charging_enemies == 0 {
                    (PolicyStyle::Assault, true)
                } else if charging_enemies > our_len + 2 {
                    (PolicyStyle::Phalanx, true)
                } else {
                    (PolicyStyle::Assault, true)
                }
            }
        };

        let plan = generate_seed_plan_with_escape(inp, &state.sim, ctx, style, sc_buf, flank_esc);
        if plan.is_empty() {
            break;
        }
        for act in &plan {
            if apply_player_action_and_events(&mut state, act, inp, ctx, sc_buf) {
                break;
            }
        }

        // Exact MAIN.EXE NPCs + Enemy Phase + Turn Regen (skip expensive per-turn summary metrics until end!)
        finish_turn_after_player(&mut state, pre_bhp, inp, ctx, sc_buf, false);
        *sims_run += 1;

        // Track max escape progress cleanly
        if let Some(ref emap) = ctx.escape_map {
            let mut best_d = 0xffffi32;
            for &os in &ctx.tracked_ours {
                if ctx.can_trigger_exit(inp, os) && state.sim.units[os as usize].status == status::FIELD {
                    let ou = &state.sim.units[os as usize];
                    let d = emap[ou.y as usize * st.width + ou.x as usize] as i32;
                    if d < best_d {
                        best_d = d;
                    }
                }
            }
            if best_d < 0xffff && ctx.init_escape_dist < 0xffff {
                let ep = ctx.init_escape_dist - best_d;
                if ep > max_esc_prog {
                    max_esc_prog = ep;
                }
            }
        }

        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }
    }

    // Compute final summary metrics ONCE at end of playout!
    recompute_rollout_metrics(&mut state, inp, ctx);
    let mut enemies_left = 0usize;
    let mut end_foe_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if state.sim.units[s].status == status::FIELD {
            enemies_left += 1;
            end_foe_hp += state.sim.officer_of(s as u8).hp as i32;
        }
    }
    let enemy_hp_ratio = if ctx.init_enemy_hp > 0 {
        (end_foe_hp as f32) / (ctx.init_enemy_hp as f32)
    } else {
        0.0
    };
    let mut final_escape_dist = 0xffffu16;
    if let Some(ref emap) = ctx.escape_map {
        for &os in &ctx.tracked_ours {
            if ctx.can_trigger_exit(inp, os) && state.sim.units[os as usize].status == status::FIELD {
                let ou = &state.sim.units[os as usize];
                let d = emap[ou.y as usize * st.width + ou.x as usize];
                if d < final_escape_dist {
                    final_escape_dist = d;
                }
            }
        }
    }

    let res = PlayoutResult {
        won: state.won_turn > 0 && state.vip_dead_turn == 0,
        won_by_early_exit: state.won_by_early_exit,
        vip_dead: state.vip_dead_turn > 0,
        vip_dead_turn: state.vip_dead_turn,
        won_turn: state.won_turn,
        turns_played,
        ally_deaths: state.dead_ally_mask.count_ones(),
        enemies_left,
        enemy_hp_ratio,
        ally_hp_ratio: state.end_avg_hp_ratio,
        vip_min_hp_ratio: state.vip_min_hp_ratio,
        weighted_exp: state.weighted_exp_gained,
        max_escape_progress: max_esc_prog.max(state.escape_progress),
        final_escape_dist,
        items_used: state.items_used,
        switch_activated: state.switch_activated,
        duel_triggered: state.duel_triggered,
    };
    (res, state)
}

#[allow(clippy::too_many_arguments)]
pub fn run_full_battle_playout(
    start_state: &RolloutState,
    first_turn_actions: Option<&[DirectAction]>,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    mode: PlayoutMode,
    max_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> PlayoutResult {
    run_full_battle_playout_with_state(
        start_state,
        first_turn_actions,
        inp,
        ctx,
        mode,
        max_turns,
        seed,
        sc_buf,
        ws,
        sims_run,
    )
    .0
}
