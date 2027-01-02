//! Full-Strength Full-Battle Playout Engine (up to 50 turns to battle end!)
//! Uses 100% EXACT MAIN.EXE physics (`apply_player_action_and_events` + `finish_turn_after_player`),
//! including real MAP_CHIP terrain overrides, real ambush enemy spawns, scheduled turn reinforcements,
//! duels/defections, and escape exits — AND uses our FULL-STRENGTH `generate_seed_plan_with_escape`
//! (`SquadRolePlan`, fort-buster, tactic books, Band MP aura, VIP rear anchor, anti-corner-trap,
//! 0-item fortress shuttle, zipper escape) so playouts have ZERO weak-policy bias!

use crate::engine::ai::AiScratch;
use crate::engine::rules::{max_hp, Rng};
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::sim::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlayoutMode {
    Combat,
    SiegeBreach,
    Phalanx,
    PhalanxLeft,
    PhalanxRight,
    SupportPhalanx,
    SupportBreach,
    Defense,
    KiteAmbush,
    Heal,
    ChokeHold,
    FortressHold,
    BossRush,
    BossRushDirect,
    SafeBossCorridor,
    SiegePush,
    SafeKite,
    FunnelPhalanx,
    EscapeFlank,
    EscapeRearguard,
    EscapeDirect,
    EscapeLeft,
    EscapeRight,
    EscapeFlankLeft,
    EscapeFlankRight,
    FightThenEscape,
    Regroup,
    SpecialWin,
    SpecialWinDirect,
    SpecialWinLeft,
    SpecialWinRight,
    SurviveHold,
    SafeFarm,
    BossProxFarm,
    TacticBurn,
    RecShuttleFarm,
    ExitHoldFarm,
}

/// Rolling-horizon macro genome: either a 3-phase schedule (`seq_len == 0`) or a closed-loop
/// Beam-discovered sequence of up to 24 policy modes + optional per-ply VIP spatial targets (`seq_len > 0`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlayoutSchedule {
    pub m1: PlayoutMode,
    pub t1: usize,
    pub m2: PlayoutMode,
    pub t2: usize,
    pub m3: PlayoutMode,
    pub seq: [PlayoutMode; 24],
    pub vip_ov: [(u8, u8); 24],
    pub seq_len: u8,
    pub seq_stride: u8,
    pub seq_offset: u8,
}

impl PlayoutSchedule {
    #[inline]
    pub const fn single(mode: PlayoutMode) -> Self {
        Self {
            m1: mode,
            t1: 99,
            m2: mode,
            t2: 99,
            m3: mode,
            seq: [mode; 24],
            vip_ov: [(0xff, 0xff); 24],
            seq_len: 0,
            seq_stride: 1,
            seq_offset: 0,
        }
    }

    #[inline]
    pub const fn two_phase(early: PlayoutMode, switch_turn: usize, late: PlayoutMode) -> Self {
        Self {
            m1: early,
            t1: switch_turn,
            m2: late,
            t2: 99,
            m3: late,
            seq: [late; 24],
            vip_ov: [(0xff, 0xff); 24],
            seq_len: 0,
            seq_stride: 1,
            seq_offset: 0,
        }
    }

    #[inline]
    pub const fn three_phase(m1: PlayoutMode, t1: usize, m2: PlayoutMode, t2: usize, m3: PlayoutMode) -> Self {
        Self {
            m1,
            t1,
            m2,
            t2,
            m3,
            seq: [m3; 24],
            vip_ov: [(0xff, 0xff); 24],
            seq_len: 0,
            seq_stride: 1,
            seq_offset: 0,
        }
    }

    #[inline]
    pub fn from_modes(modes: &[PlayoutMode], stride: usize) -> Self {
        Self::from_modes_with_ov(modes, &[(0xff, 0xff); 24], stride)
    }

    #[inline]
    pub fn from_modes_with_ov(modes: &[PlayoutMode], ov: &[(u8, u8); 24], stride: usize) -> Self {
        let first = modes.first().copied().unwrap_or(PlayoutMode::Phalanx);
        let last = modes.last().copied().unwrap_or(first);
        let any_esc = modes.iter().any(|m| {
            matches!(
                m,
                PlayoutMode::EscapeFlank
                    | PlayoutMode::EscapeRearguard
                    | PlayoutMode::EscapeDirect
                    | PlayoutMode::EscapeLeft
                    | PlayoutMode::EscapeRight
                    | PlayoutMode::EscapeFlankLeft
                    | PlayoutMode::EscapeFlankRight
                    | PlayoutMode::FightThenEscape
            )
        });
        let tail = if matches!(last, PlayoutMode::Heal | PlayoutMode::ChokeHold | PlayoutMode::FortressHold | PlayoutMode::Regroup) {
            if any_esc {
                PlayoutMode::EscapeDirect
            } else {
                PlayoutMode::Phalanx
            }
        } else {
            last
        };
        let mut seq = [tail; 24];
        let mut vip_ov = [(0xff, 0xff); 24];
        let n = modes.len().min(24);
        let mut i = 0;
        while i < n {
            seq[i] = modes[i];
            vip_ov[i] = ov[i];
            i += 1;
        }
        Self {
            m1: first,
            t1: stride.max(1),
            m2: tail,
            t2: 99,
            m3: tail,
            seq,
            vip_ov,
            seq_len: n as u8,
            seq_stride: stride.clamp(1, 4) as u8,
            seq_offset: 0,
        }
    }

    /// Shift this rolling-horizon schedule forward by 1 executed turn for Cross-Turn Plan Persistence.
    pub fn advance_one_turn(&self) -> Self {
        if self.seq_len > 0 {
            let stride = (self.seq_stride as usize).max(1);
            let next_off = (self.seq_offset as usize) + 1;
            if next_off < stride {
                let mut out = *self;
                out.seq_offset = next_off as u8;
                return out;
            }
            let n = self.seq_len as usize;
            if n <= 1 {
                return Self::single(self.m3);
            }
            let mut seq = [self.m3; 24];
            let mut vip_ov = [(0xff, 0xff); 24];
            for i in 0..(n - 1) {
                seq[i] = self.seq[i + 1];
                vip_ov[i] = self.vip_ov[i + 1];
            }
            return Self {
                m1: seq[0],
                t1: stride,
                m2: self.m3,
                t2: 99,
                m3: self.m3,
                seq,
                vip_ov,
                seq_len: (n - 1) as u8,
                seq_stride: self.seq_stride,
                seq_offset: 0,
            };
        }
        if self.t1 < 99 {
            if self.t1 > 1 {
                let mut out = *self;
                out.t1 -= 1;
                if out.t2 < 99 {
                    out.t2 = out.t2.saturating_sub(1);
                }
                out
            } else if self.t2 < 99 && self.t2 > 1 {
                Self::two_phase(self.m2, self.t2 - 1, self.m3)
            } else if self.t2 <= 1 {
                Self::single(self.m3)
            } else {
                Self::single(self.m2)
            }
        } else {
            *self
        }
    }

    #[inline]
    pub fn mode_at(&self, step: usize) -> PlayoutMode {
        if self.seq_len > 0 {
            let stride = (self.seq_stride as usize).max(1);
            let idx = (step + (self.seq_offset as usize)) / stride;
            if idx < (self.seq_len as usize) {
                return self.seq[idx];
            }
            return self.m3;
        }
        if step < self.t1 {
            self.m1
        } else if step < self.t2 {
            self.m2
        } else {
            self.m3
        }
    }

    #[inline]
    pub fn final_mode(&self) -> PlayoutMode {
        if self.seq_len > 0 {
            return self.m3;
        }
        if self.t2 < 99 {
            self.m3
        } else if self.t1 < 99 {
            self.m2
        } else {
            self.m1
        }
    }

    #[inline]
    pub fn is_escape_final(&self) -> bool {
        matches!(
            self.final_mode(),
            PlayoutMode::EscapeFlank
                | PlayoutMode::EscapeRearguard
                | PlayoutMode::EscapeDirect
                | PlayoutMode::EscapeLeft
                | PlayoutMode::EscapeRight
                | PlayoutMode::EscapeFlankLeft
                | PlayoutMode::EscapeFlankRight
                | PlayoutMode::FightThenEscape
                | PlayoutMode::ExitHoldFarm
        )
    }

    #[inline]
    pub fn is_farm_final(&self) -> bool {
        matches!(
            self.final_mode(),
            PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm
        )
    }

    #[inline]
    pub fn has_farm_phase(&self) -> bool {
        matches!(
            self.m1,
            PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm | PlayoutMode::ExitHoldFarm
        ) || (self.t1 < 99
            && matches!(
                self.m2,
                PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm | PlayoutMode::ExitHoldFarm
            ))
            || (self.t2 < 99
                && matches!(
                    self.m3,
                    PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm | PlayoutMode::ExitHoldFarm
                ))
    }

    #[inline]
    pub fn farm_end_step(&self) -> usize {
        if self.is_farm_final() || self.final_mode() == PlayoutMode::ExitHoldFarm {
            99
        } else if matches!(
            self.m1,
            PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm | PlayoutMode::ExitHoldFarm
        ) {
            self.t1
        } else if self.t1 < 99
            && matches!(
                self.m2,
                PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm | PlayoutMode::ExitHoldFarm
            )
        {
            self.t2
        } else {
            0
        }
    }

    #[inline]
    pub fn is_multi_phase(&self) -> bool {
        if self.seq_len > 1 {
            return self.seq[..self.seq_len as usize].iter().any(|&m| m != self.seq[0]);
        }
        self.t1 < 99 && (self.m1 != self.m2 || (self.t2 < 99 && self.m2 != self.m3))
    }
}

#[inline]
pub fn playout_mode_side(mode: PlayoutMode, funnel_farm_carry: bool) -> i8 {
    match mode {
        PlayoutMode::EscapeLeft | PlayoutMode::PhalanxLeft | PlayoutMode::SpecialWinLeft => -1,
        PlayoutMode::EscapeRight | PlayoutMode::PhalanxRight | PlayoutMode::SpecialWinRight => 1,
        PlayoutMode::EscapeFlankLeft => -3,
        PlayoutMode::EscapeFlankRight => 3,
        PlayoutMode::SupportPhalanx | PlayoutMode::SupportBreach => 2,
        PlayoutMode::BossRushDirect => 4,
        PlayoutMode::SiegePush => 5,
        PlayoutMode::SafeKite => 6,
        PlayoutMode::FunnelPhalanx => 7,
        PlayoutMode::SafeBossCorridor => 8,
        PlayoutMode::EscapeRearguard => 9,
        PlayoutMode::FortressHold => 10,
        PlayoutMode::TacticBurn => 11,
        PlayoutMode::RecShuttleFarm => 12,
        PlayoutMode::ExitHoldFarm => 13,
        PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm if funnel_farm_carry => 7,
        _ => 0,
    }
}

/// Canonical `(PolicyStyle, flank_esc, esc_side)` mapping for a `PlayoutMode` (shared by Beam replay & Cross-Turn Plan Persistence).
#[inline]
pub fn playout_mode_dispatch(mode: PlayoutMode) -> (PolicyStyle, bool, i8) {
    let side = playout_mode_side(mode, false);
    let (style, flank) = match mode {
        PlayoutMode::EscapeFlank | PlayoutMode::EscapeRearguard | PlayoutMode::FightThenEscape => (PolicyStyle::Escape, true),
        PlayoutMode::EscapeDirect
        | PlayoutMode::EscapeLeft
        | PlayoutMode::EscapeRight
        | PlayoutMode::EscapeFlankLeft
        | PlayoutMode::EscapeFlankRight => (PolicyStyle::Escape, false),
        PlayoutMode::Phalanx
        | PlayoutMode::PhalanxLeft
        | PlayoutMode::PhalanxRight
        | PlayoutMode::SupportPhalanx
        | PlayoutMode::SafeKite
        | PlayoutMode::FunnelPhalanx
        | PlayoutMode::SafeBossCorridor
        | PlayoutMode::ExitHoldFarm
        | PlayoutMode::FortressHold => (PolicyStyle::Phalanx, true),
        PlayoutMode::SiegeBreach | PlayoutMode::SupportBreach | PlayoutMode::SiegePush => (PolicyStyle::Assault, false),
        PlayoutMode::Combat => (PolicyStyle::Assault, true),
        PlayoutMode::Heal => (PolicyStyle::RegroupHeal, true),
        PlayoutMode::Defense | PlayoutMode::KiteAmbush => (PolicyStyle::BaitSafe, true),
        PlayoutMode::BossRush | PlayoutMode::BossRushDirect => (PolicyStyle::BossStrike, false),
        PlayoutMode::ChokeHold => (PolicyStyle::ChokeHold, true),
        PlayoutMode::Regroup => (PolicyStyle::RegroupVip, true),
        PlayoutMode::SpecialWinDirect | PlayoutMode::SpecialWinLeft | PlayoutMode::SpecialWinRight => (PolicyStyle::SpecialWin, false),
        PlayoutMode::SpecialWin => (PolicyStyle::SpecialWin, true),
        PlayoutMode::SurviveHold => (PolicyStyle::SurviveHold, true),
        PlayoutMode::SafeFarm | PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm => (PolicyStyle::SafeFarm, true),
        PlayoutMode::BossProxFarm => (PolicyStyle::SafeFarm, false),
    };
    (style, flank, side)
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
    pub boss_hp_ratio: f32,
    pub boss_raw_dmg: f32,
    pub boss_approach: f32,
    pub ally_hp_ratio: f32,
    pub vip_min_hp_ratio: f32,
    pub weighted_exp: f32,
    pub funnel_exp: f32,
    pub max_escape_progress: i32,
    pub final_escape_dist: u16,
    pub items_used: u16,
    pub switch_activated: bool,
    pub duel_triggered: bool,
}

/// Reusable workspace for zero-allocation playout stepping.
pub struct PlayoutWorkspace {
    pub grid_buf: Vec<u8>,
}

impl PlayoutWorkspace {
    pub fn new(cells: usize) -> Self {
        Self {
            grid_buf: vec![NONE; cells],
        }
    }
}

/// Runs a FULL-STRENGTH full-battle playout from `start_state` for up to `max_turns` (up to 50 turns!)
/// using 100% exact MAIN.EXE turn stepping and full-strength `generate_seed_plan_with_state`.
/// Supports both single-mode and multi-phase 3-stage `PlayoutSchedule` trajectories!
#[allow(clippy::too_many_arguments)]
pub fn run_scheduled_playout_with_state(
    start_state: &RolloutState,
    first_turn_actions: Option<&[DirectAction]>,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    schedule: PlayoutSchedule,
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
                if (rein.effect_flags & 16) != 0 {
                    state.victory_switches_expired = true;
                }
            }
        }

        // Count actable allies, alive enemies, charging enemies, and hair-trigger WAIT enemies
        let mut our_len = 0usize;
        for s in 0..PLAYER_SLOTS {
            if st.is_controllable(s as u8) && state.sim.units[s].status == status::FIELD {
                our_len += 1;
            }
        }
        let mut foe_len = 0usize;
        let mut charging_enemies = 0usize;
        let mut wait_enemies = 0usize;
        for s in PLAYER_SLOTS..UNIT_SLOTS {
            let eu = &state.sim.units[s];
            if eu.status == status::FIELD {
                foe_len += 1;
                if (eu.flags & unit_flag::CONFUSED) == 0 {
                    if eu.mode == ai_mode::WAIT {
                        wait_enemies += 1;
                    } else if eu.mode != ai_mode::HOLD {
                        charging_enemies += 1;
                    }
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

        let active_mode = schedule.mode_at(step);
        let zero_items = ctx.total_team_hp_items == 0;
        let mobile_foes = charging_enemies + wait_enemies;

        // Precompute SafeFarm / spare-sandbag state for ALL schedules with a SafeFarm/BossProxFarm phase (including bounded bursts!)
        let is_farm_sched = schedule.has_farm_phase() && step < schedule.farm_end_step();
        let is_prox_farm = active_mode == PlayoutMode::BossProxFarm || schedule.final_mode() == PlayoutMode::BossProxFarm;
        let boss_alive = ctx.boss_slot != NONE
            && state.sim.units[ctx.boss_slot as usize].status == status::FIELD;
        let dyn_sb = if is_farm_sched {
            crate::planner::farm::effective_sandbag_slot(inp, &state.sim, ctx)
        } else {
            ctx.sandbag_slot
        };
        let sb_alive = dyn_sb != NONE
            && state.sim.units[dyn_sb as usize].status == status::FIELD;
        let mut non_sb_foes = 0usize;
        let mut local_non_sb_threats = 0usize;
        let mut boss_in_reach = false;
        let mut min_duel_turns = 99i32;
        let mut stop_buf = 6i32;
        let mut spare_sb = false;
        let mut has_ending_duel_alive = false;
        let sim_rem = (max_turns as i32) - (step as i32);
        let eff_rem = rem_left.min(sim_rem);
        if is_farm_sched {
            let mut our_pos: [(usize, usize); PLAYER_SLOTS] = [(0, 0); PLAYER_SLOTS];
            let mut our_pos_len = 0usize;
            for os in 0..PLAYER_SLOTS {
                if st.is_controllable(os as u8) && state.sim.units[os].status == status::FIELD {
                    our_pos[our_pos_len] = (state.sim.units[os].x as usize, state.sim.units[os].y as usize);
                    our_pos_len += 1;
                }
            }
            let mut min_boss_d = 99usize;
            if boss_alive && our_pos_len > 0 {
                let bu = &state.sim.units[ctx.boss_slot as usize];
                let bx = bu.x as usize;
                let by = bu.y as usize;
                for &(ox, oy) in &our_pos[..our_pos_len] {
                    let d = manhattan(ox, oy, bx, by);
                    if d < min_boss_d {
                        min_boss_d = d;
                    }
                }
                boss_in_reach = min_boss_d <= 5;
            }
            let boss_xy = if boss_alive {
                let bu = &state.sim.units[ctx.boss_slot as usize];
                Some((bu.x as usize, bu.y as usize))
            } else {
                None
            };
            for s in PLAYER_SLOTS..UNIT_SLOTS {
                if state.sim.units[s].status == status::FIELD {
                    let su8 = s as u8;
                    let is_pb = !inp.rout_victory_only && su8 == ctx.boss_slot;
                    if su8 != dyn_sb && !is_pb {
                        non_sb_foes += 1;
                        let eu = &state.sim.units[s];
                        let ex = eu.x as usize;
                        let ey = eu.y as usize;
                        let is_mobile = eu.mode == ai_mode::MOVE_TO || eu.mode == ai_mode::ATTACK_NEAREST;
                        let is_local = if is_mobile {
                            our_pos[..our_pos_len].iter().any(|&(ox, oy)| manhattan(ox, oy, ex, ey) <= 12)
                        } else if let Some((bx, by)) = boss_xy {
                            manhattan(bx, by, ex, ey) <= 5
                        } else {
                            our_pos[..our_pos_len].iter().any(|&(ox, oy)| manhattan(ox, oy, ex, ey) <= 5)
                        };
                        if is_local {
                            local_non_sb_threats += 1;
                        }
                    }
                }
            }
            for d in &inp.duels {
                let ends_here = d.ends_battle
                    || (d.is_defect && (d.enemy_slot == ctx.boss_slot || foe_len <= 2));
                if ends_here
                    && state.sim.units[d.ally_slot as usize].status == status::FIELD
                    && state.sim.units[d.enemy_slot as usize].status == status::FIELD
                {
                    let au = &state.sim.units[d.ally_slot as usize];
                    let eu = &state.sim.units[d.enemy_slot as usize];
                    let dist = manhattan(au.x as usize, au.y as usize, eu.x as usize, eu.y as usize) as i32;
                    let mp = (crate::engine::rules::move_points(state.sim.officer_of(d.ally_slot), &st.items) as i32).max(2);
                    let t = (dist + mp - 1) / mp + 2;
                    if t < min_duel_turns {
                        min_duel_turns = t;
                    }
                }
            }
            has_ending_duel_alive = min_duel_turns < 99;
            let all_switches_done = (state.triggered_switch_mask & ctx.all_switch_mask) == ctx.all_switch_mask;
            let boss_prox_farm = all_switches_done
                && !inp.rout_victory_only
                && boss_alive
                && boss_in_reach
                && local_non_sb_threats == 0;
            let boss_travel_pad = if boss_alive && !inp.rout_victory_only && min_boss_d < 99 {
                ((min_boss_d as i32).saturating_sub(2) / 3).clamp(0, 6)
            } else {
                0
            };
            stop_buf = if has_ending_duel_alive && (foe_len <= 2 || boss_prox_farm) {
                min_duel_turns.clamp(3, 8)
            } else if foe_len == 1 || boss_prox_farm {
                let base_b = if ctx.boss_on_rec && boss_alive {
                    if our_len >= 6 && boss_travel_pad == 0 {
                        if max_hp(state.sim.officer_of(ctx.boss_slot)) >= 1200 { 4 } else { 3 }
                    } else if max_hp(state.sim.officer_of(ctx.boss_slot)) >= 1200 {
                        7
                    } else {
                        6
                    }
                } else if boss_prox_farm && foe_len > 1 {
                    4
                } else {
                    3
                };
                (base_b + boss_travel_pad).clamp(3, 12)
            } else {
                let rout_pad = if inp.rout_victory_only && foe_len > 1 {
                    (foe_len as i32) / 2
                } else {
                    0
                };
                (ctx.finish_buffer + rout_pad + boss_travel_pad + if ctx.boss_on_rec && boss_alive { 4 } else { 2 }).clamp(4, 15)
            };
            let mut farm_exhausted = false;
            let active_sb = if (is_prox_farm && boss_prox_farm)
                || (!inp.rout_victory_only
                    && boss_alive
                    && (dyn_sb == NONE
                        || dyn_sb == ctx.boss_slot
                        || state.sim.units[dyn_sb as usize].status != status::FIELD))
            {
                ctx.boss_slot
            } else {
                dyn_sb
            };
            if active_sb != NONE
                && state.sim.units[active_sb as usize].status == status::FIELD
                && (non_sb_foes == 0 || (is_prox_farm && boss_prox_farm))
            {
                let mut has_live_band = false;
                let mut has_live_supply = false;
                let mut has_confuse_mp = false;
                let mut has_any_farm_mp = false;
                let mut cbuf = [0u8; TACTIC_COUNT];
                for os in 0..PLAYER_SLOTS {
                    if st.is_controllable(os as u8) && state.sim.units[os].status == status::FIELD {
                        let ou = &state.sim.units[os];
                        let oo = state.sim.officer_of(os as u8);
                        if oo.cls == CLASS_BAND {
                            has_live_band = true;
                        } else if oo.cls == CLASS_SUPPLY {
                            has_live_supply = true;
                        }
                        if ou.mp >= 4 {
                            let clen = crate::engine::rules::castable_tactics_into(oo, ou.mp, &st.learn, &mut cbuf);
                            for &tid in &cbuf[..clen] {
                                if (15..=17).contains(&tid) {
                                    has_confuse_mp = true;
                                    has_any_farm_mp = true;
                                } else if (18..=35).contains(&tid) || (tid <= 14 && TACTIC_MP[tid as usize] <= 6) {
                                    has_any_farm_mp = true;
                                }
                            }
                        }
                    }
                }
                let mut has_live_ranged = false;
                for os in 0..PLAYER_SLOTS {
                    if st.is_controllable(os as u8) && state.sim.units[os].status == status::FIELD {
                        let oo = state.sim.officer_of(os as u8);
                        if CLASS_RANGE[oo.cls as usize] >= 2 && oo.cls != CLASS_BAND && oo.cls != CLASS_SUPPLY {
                            has_live_ranged = true;
                            break;
                        }
                    }
                }
                let sbu = &state.sim.units[active_sb as usize];
                let sbo = state.sim.officer_of(active_sb);
                let sb_zero_counter = (3..=5).contains(&sbo.cls)
                    || sbo.cls == CLASS_BAND
                    || sbo.cls == CLASS_SUPPLY
                    || sbo.cls == 17;
                let sb_mobile_melee = sbu.mode != ai_mode::HOLD && !sb_zero_counter;
                let sb_is_confused = (sbu.flags & unit_flag::CONFUSED) != 0;
                let sb_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, &state.sim, sbu.x as usize, sbu.y as usize);
                let hold_shuttle_ok = (sbu.mode == ai_mode::HOLD || sb_zero_counter)
                    && (!ctx.all_rec_coords.is_empty() || has_live_ranged || sb_zero_counter)
                    && sbo.hp >= 180;
                let rec_tank_ok = !has_live_band
                    && foe_len <= 2
                    && (!ctx.all_rec_coords.is_empty() || has_live_supply);
                let ranged_rec_ok = has_live_ranged && sb_on_rec && sbo.hp >= 180 && (!sb_mobile_melee || sb_is_confused);
                farm_exhausted = !has_live_band
                    && ((sb_mobile_melee && !has_confuse_mp && !sb_is_confused && !rec_tank_ok)
                        || (!has_any_farm_mp
                            && !has_live_supply
                            && !(sb_on_rec && (sbu.mode == ai_mode::HOLD || foe_len <= 2))
                            && !hold_shuttle_ok
                            && !ranged_rec_ok
                            && !rec_tank_ok
                            && sbo.hp < 340));
            }
            spare_sb = (sb_alive || (!inp.rout_victory_only && boss_alive)) && eff_rem > stop_buf && !farm_exhausted;
        }
        if !spare_sb
            && inp.exit_bonus_exp > inp.combat_bonus_exp
            && schedule.is_escape_final()
            && !matches!(
                active_mode,
                PlayoutMode::EscapeFlank
                    | PlayoutMode::EscapeDirect
                    | PlayoutMode::EscapeRearguard
                    | PlayoutMode::EscapeLeft
                    | PlayoutMode::EscapeRight
                    | PlayoutMode::EscapeFlankLeft
                    | PlayoutMode::EscapeFlankRight
            )
            && rem_left > 3
        {
            spare_sb = true;
        }
        let all_switches_done = (state.triggered_switch_mask & ctx.all_switch_mask) == ctx.all_switch_mask;
        let farm_phase_b_ready = is_farm_sched
            && spare_sb
            && all_switches_done
            && (non_sb_foes == 0
                || (!inp.rout_victory_only
                    && boss_alive
                    && boss_in_reach
                    && local_non_sb_threats == 0
                    && (is_prox_farm || eff_rem <= stop_buf + 8)));

        let mut exit_hold_approach = false;
        let mut exit_hold_release = false;
        let mut exit_hold_release_buf = 4i32;
        if active_mode == PlayoutMode::ExitHoldFarm {
            let er_slot = ctx.exit_runner_slot(inp, &state.sim);
            let mut er_d_exit = 20u16;
            let mut er_mp = 4u16;
            let mut any_in_pocket = false;
            if let Some(em) = ctx.escape_map.as_deref() {
                if inp.any_ally_exit {
                    for &os in &ctx.tracked_ours {
                        if state.sim.units[os as usize].status == status::FIELD && ctx.can_trigger_exit(inp, os) {
                            let ou = &state.sim.units[os as usize];
                            let oo = state.sim.officer_of(os);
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
                } else if er_slot != NONE && state.sim.units[er_slot as usize].status == status::FIELD {
                    let eru = &state.sim.units[er_slot as usize];
                    let ero = state.sim.officer_of(er_slot);
                    er_d_exit = em[eru.y as usize * st.width + eru.x as usize];
                    er_mp = (crate::engine::rules::move_points(ero, &st.items) as u16).max(2);
                    any_in_pocket = er_d_exit <= er_mp;
                }
            }
            let escorts_near_exit = if er_slot != NONE && state.sim.units[er_slot as usize].status == status::FIELD {
                let eru = &state.sim.units[er_slot as usize];
                ctx.tracked_ours
                    .iter()
                    .filter(|&&os| {
                        if os == er_slot || state.sim.units[os as usize].status != status::FIELD {
                            return false;
                        }
                        let ou = &state.sim.units[os as usize];
                        let oo = state.sim.officer_of(os);
                        let hp_ok = (oo.hp as u32) * 100 >= (max_hp(oo).max(1) as u32) * 45;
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
            for es in PLAYER_SLOTS..UNIT_SLOTS {
                let eu = &state.sim.units[es];
                if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
                    continue;
                }
                let eo = state.sim.officer_of(es as u8);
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
            let strong_item_escort = item_backed_hold && our_len >= 4 && escorts_near_exit >= 2 && vip_hp_r >= 0.65;
            let clean_mopup_hold = early_non_band && our_len >= 3 && foe_len <= 2 && escorts_near_exit >= 1 && vip_hp_r >= 0.65;
            let safe_uncontested_hold = early_non_band
                && our_len >= 4
                && escorts_near_exit >= 2
                && vip_hp_r >= 0.72
                && foe_len <= 6
                && exit_foes_near <= 1
                && !foe_reaches_exit;
            let early_dominant_hold = early_non_band
                && our_len >= 3
                && escorts_near_exit >= 2
                && vip_hp_r >= 0.70
                && (foe_len <= our_len || (charging_enemies <= 1 && foe_len <= 6));
            let exit_contested = if clean_mopup_hold || early_dominant_hold {
                false
            } else if strong_item_escort {
                exit_foes_near >= 4 || (foe_reaches_exit && exit_foes_near >= 3)
            } else {
                exit_foes_near >= 2
                    || (foe_reaches_exit && (!item_backed_hold || our_len <= 2 || escorts_near_exit == 0))
            };
            let eta = if er_d_exit < 0xffff {
                ((er_d_exit as i32) + (er_mp as i32) - 1) / (er_mp as i32) + 1
            } else {
                12
            };
            exit_hold_release_buf = (eta + 2).clamp(3, 18);
            let can_idle_farm_empty = foe_len == 0
                && (ctx.has_band_unit || ctx.has_area_heal || ctx.has_heal_tactic);
            let foe_cap_exceeded = if strong_item_escort || safe_uncontested_hold || early_dominant_hold {
                foe_len >= 7
            } else {
                foe_len >= 4 && (!item_backed_hold || escorts_near_exit < 2)
            };
            exit_hold_approach = !any_in_pocket;
            exit_hold_release = rem_left <= exit_hold_release_buf
                || vip_hp_r < 0.58
                || exit_contested
                || (our_len <= 2 && foe_len >= 3)
                || foe_cap_exceeded
                || (foe_len == 0 && !can_idle_farm_empty);
            if exit_hold_approach || exit_hold_release {
                spare_sb = false;
            } else if inp.exit_bonus_exp > inp.combat_bonus_exp {
                spare_sb = true;
            }
        }
        let esc_side = if exit_hold_approach || exit_hold_release {
            0
        } else {
            playout_mode_side(active_mode, schedule.m1 == PlayoutMode::FunnelPhalanx && !farm_phase_b_ready)
        };
        // If this is a Beam-discovered trajectory (`seq_len > 0`) and we are inside its exact prefix,
        // replay the EXACT `(PolicyStyle, flank)` that Pass 1D Beam executed (100% bit-exact reproduction!).
        let adj_step = step + (schedule.seq_offset as usize);
        let beam_idx = adj_step / (schedule.seq_stride as usize).max(1);
        let in_beam_prefix = schedule.seq_len > 0 && beam_idx < (schedule.seq_len as usize);
        // If a WinningCombat -> SafeFarm schedule has ALREADY cleared local non-sandbag threats with spare turns,
        // transition IMMEDIATELY into SafeFarm Phase B (don't wait for step == t1)!
        let (style, flank_esc) = if in_beam_prefix {
            let (ps, pf, _) = playout_mode_dispatch(active_mode);
            (ps, pf)
        } else if is_farm_sched
            && !matches!(
                active_mode,
                PlayoutMode::SafeFarm
                    | PlayoutMode::BossProxFarm
                    | PlayoutMode::TacticBurn
                    | PlayoutMode::RecShuttleFarm
                    | PlayoutMode::ExitHoldFarm
            )
            && farm_phase_b_ready
        {
            if vip_hp_r < 0.54 {
                (PolicyStyle::RegroupHeal, true)
            } else {
                (PolicyStyle::SafeFarm, !is_prox_farm)
            }
        } else {
            match active_mode {
            PlayoutMode::EscapeFlank | PlayoutMode::EscapeRearguard => (PolicyStyle::Escape, true),
            PlayoutMode::EscapeDirect | PlayoutMode::EscapeLeft | PlayoutMode::EscapeRight | PlayoutMode::EscapeFlankLeft | PlayoutMode::EscapeFlankRight => (PolicyStyle::Escape, false),
            PlayoutMode::FightThenEscape => {
                if step < 2 {
                    (PolicyStyle::Phalanx, true)
                } else {
                    (PolicyStyle::Escape, true)
                }
            }
            PlayoutMode::SpecialWin | PlayoutMode::SpecialWinDirect | PlayoutMode::SpecialWinLeft | PlayoutMode::SpecialWinRight => {
                let flank_sw = active_mode == PlayoutMode::SpecialWin;
                let active_sw_mask = if state.victory_switches_expired {
                    ctx.all_switch_mask & !ctx.victory_switch_mask
                } else {
                    ctx.all_switch_mask
                };
                let any_sw_pending = active_sw_mask != 0
                    && (state.triggered_switch_mask & active_sw_mask) != active_sw_mask;
                let any_special_alive = any_sw_pending
                    || inp.duels.iter().any(|d| {
                        (d.ends_battle || d.is_map_unlock || d.is_defect)
                            && state.sim.units[d.ally_slot as usize].status == status::FIELD
                            && state.sim.units[d.enemy_slot as usize].status == status::FIELD
                    });
                if any_special_alive {
                    (PolicyStyle::SpecialWin, flank_sw)
                } else if ctx.boss_slot != NONE && !inp.rout_victory_only && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                    (PolicyStyle::BossStrike, false)
                } else {
                    (PolicyStyle::Assault, false)
                }
            }
            PlayoutMode::SurviveHold => (PolicyStyle::SurviveHold, true),
            PlayoutMode::BossRush | PlayoutMode::BossRushDirect => {
                if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                    (PolicyStyle::BossStrike, false)
                } else {
                    (PolicyStyle::Assault, false)
                }
            }
            PlayoutMode::SafeBossCorridor => {
                if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if !spare_sb && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, false)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::Phalanx | PlayoutMode::PhalanxLeft | PlayoutMode::PhalanxRight | PlayoutMode::SupportPhalanx | PlayoutMode::FunnelPhalanx => {
                let prefer_exit_win = inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_buf = (ctx.escape_turns_needed + 3).clamp(5, 16);
                let esc_emerg = (ctx.escape_turns_needed + 1).clamp(3, 10);
                if prefer_exit_win && rem_left <= esc_emerg && vip_hp_r >= 0.28 {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if prefer_exit_win
                    && (foe_len <= 1
                        || (!spare_sb && foe_len <= 2)
                        || (rem_left <= esc_buf && foe_len <= 4))
                {
                    (PolicyStyle::Escape, true)
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::SafeKite => {
                let prefer_exit_win = inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_buf = (ctx.escape_turns_needed + 3).clamp(5, 16);
                let esc_emerg = (ctx.escape_turns_needed + 1).clamp(3, 10);
                if prefer_exit_win && rem_left <= esc_emerg && vip_hp_r >= 0.28 {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.68 {
                    (PolicyStyle::RegroupHeal, true)
                } else if prefer_exit_win
                    && (foe_len <= 1 || (rem_left <= esc_buf && foe_len <= 4))
                {
                    (PolicyStyle::Escape, true)
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::Defense => {
                let prefer_exit_win = inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_buf = (ctx.escape_turns_needed + 3).clamp(5, 16);
                let esc_emerg = (ctx.escape_turns_needed + 1).clamp(3, 10);
                if prefer_exit_win && rem_left <= esc_emerg && vip_hp_r >= 0.28 {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.58 {
                    (PolicyStyle::RegroupHeal, true)
                } else if prefer_exit_win
                    && (foe_len <= 1 || (rem_left <= esc_buf && foe_len <= 4))
                {
                    (PolicyStyle::Escape, true)
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, true)
                } else if ((zero_items || (!ctx.has_band_unit && !ctx.has_area_heal)) && wait_enemies >= 2 && charging_enemies == 0)
                    || charging_enemies >= our_len + 2
                {
                    (PolicyStyle::BaitSafe, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::KiteAmbush => {
                // Closed-loop event-reactive ambush handling: advance in Phalanx until ambush/defeat-wakeup pops,
                // then immediately absorb & shred the waking wave in ChokeHold/BaitSafe for 4 turns before counterattacking!
                let prefer_exit_win = inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_buf = (ctx.escape_turns_needed + 3).clamp(5, 16);
                let esc_emerg = (ctx.escape_turns_needed + 1).clamp(3, 10);
                let in_ambush_shock = state.ambush_popped
                    && state.depth <= state.ambush_popped_turn.saturating_add(4)
                    && charging_enemies >= 3;
                if prefer_exit_win && rem_left <= esc_emerg && vip_hp_r >= 0.28 {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.58 {
                    (PolicyStyle::RegroupHeal, true)
                } else if prefer_exit_win && (foe_len <= 1 || (rem_left <= esc_buf && foe_len <= 4)) {
                    (PolicyStyle::Escape, true)
                } else if in_ambush_shock {
                    if !ctx.choke_coords.is_empty() && state.depth <= state.ambush_popped_turn.saturating_add(2) {
                        (PolicyStyle::ChokeHold, true)
                    } else {
                        (PolicyStyle::BaitSafe, true)
                    }
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::Heal => (PolicyStyle::RegroupHeal, true),
            PlayoutMode::FortressHold => {
                let can_exit_close = ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let prefer_exit_win = can_exit_close && inp.exit_bonus_exp > inp.combat_bonus_exp;
                let live_esc_buf = if can_exit_close {
                    let er_slot = ctx.exit_runner_slot(inp, &state.sim);
                    if er_slot != NONE && state.sim.units[er_slot as usize].status == status::FIELD {
                        let eru = &state.sim.units[er_slot as usize];
                        let ero = state.sim.officer_of(er_slot);
                        let emp = (crate::engine::rules::move_points(ero, &st.items) as i32).max(2);
                        let d_live = ctx.escape_map.as_deref().map_or(
                            (ctx.escape_turns_needed as u16).saturating_mul(emp as u16),
                            |em| em[eru.y as usize * st.width + eru.x as usize],
                        );
                        let eta = if d_live < 0xffff {
                            ((d_live as i32) + emp - 1) / emp
                        } else {
                            ctx.escape_turns_needed
                        };
                        (eta + 6).clamp(5, 22)
                    } else {
                        (ctx.escape_turns_needed + 6).clamp(5, 22)
                    }
                } else {
                    0
                };
                if can_exit_close
                    && vip_hp_r >= 0.28
                    && ((prefer_exit_win && (rem_left <= live_esc_buf || foe_len <= 1 || (!spare_sb && foe_len <= 2)))
                        || (!prefer_exit_win && foe_len >= 4 && rem_left <= live_esc_buf))
                {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.58 {
                    (PolicyStyle::RegroupHeal, true)
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, false)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, false)
                } else if charging_enemies >= 2 && step < 10 && rem_left > ctx.finish_buffer + 8 {
                    (PolicyStyle::BaitSafe, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::ChokeHold => {
                if vip_hp_r < 0.56 {
                    (PolicyStyle::RegroupHeal, true)
                } else if !spare_sb && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 4 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 || rem_left <= ctx.finish_buffer + 5 {
                    (PolicyStyle::Assault, true)
                } else if !ctx.choke_coords.is_empty()
                    && mobile_foes >= 3
                    && step < 7
                    && (inp.turn as usize) + step < 12
                    && rem_left > ctx.finish_buffer + 8
                {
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
                } else if mobile_foes == 0 {
                    (PolicyStyle::Assault, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::TacticBurn | PlayoutMode::RecShuttleFarm => (PolicyStyle::SafeFarm, true),
            PlayoutMode::ExitHoldFarm => {
                if exit_hold_approach || exit_hold_release {
                    (PolicyStyle::Escape, true)
                } else if non_sb_foes == 0 {
                    (PolicyStyle::SafeFarm, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            PlayoutMode::SafeFarm | PlayoutMode::BossProxFarm => {
                let prefer_exit_win = inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_close_buf = if ctx.escape_reachable && !inp.escape_coords.is_empty() {
                    (ctx.escape_turns_needed + 3).max(stop_buf).min(16)
                } else {
                    0
                };
                let use_exit_closeout = esc_close_buf > 0
                    && eff_rem <= esc_close_buf
                    && (prefer_exit_win || foe_len > 3 || (boss_alive && ctx.boss_on_rec && foe_len >= 2));
                if vip_hp_r < 0.54 {
                    (PolicyStyle::RegroupHeal, true)
                } else if use_exit_closeout {
                    (PolicyStyle::Escape, true)
                } else if eff_rem <= stop_buf || (!sb_alive && (inp.rout_victory_only || !boss_alive)) {
                    if prefer_exit_win {
                        (PolicyStyle::Escape, true)
                    } else if has_ending_duel_alive && (foe_len <= 2 || eff_rem <= stop_buf) {
                        (PolicyStyle::SpecialWin, false)
                    } else if boss_alive && !inp.rout_victory_only {
                        (PolicyStyle::BossStrike, false)
                    } else {
                        (PolicyStyle::Assault, false)
                    }
                } else if farm_phase_b_ready {
                    // Phase B: ONLY sandbag/boss remains locally — zero-risk infinite EXP/Lv.99 farming!
                    (PolicyStyle::SafeFarm, !is_prox_farm)
                } else if non_sb_foes > 0 {
                    // Phase A: sweep nearby non-sandbag foes at full tactical strength while SPARING sandbag/boss!
                    if charging_enemies >= 2 && non_sb_foes >= 2 {
                        if !ctx.choke_coords.is_empty() && step < 6 && (inp.turn as usize) + step < 12 {
                            (PolicyStyle::ChokeHold, true)
                        } else {
                            (PolicyStyle::Phalanx, true)
                        }
                    } else if charging_enemies <= 1 {
                        (PolicyStyle::Assault, true)
                    } else {
                        (PolicyStyle::SafeFarm, !is_prox_farm)
                    }
                } else {
                    (PolicyStyle::SafeFarm, !is_prox_farm)
                }
            }
            PlayoutMode::SiegeBreach | PlayoutMode::SupportBreach | PlayoutMode::SiegePush => {
                // True orthogonal Stand-and-Kill / Full-Commit Breach:
                // Non-VIP fighters stand their ground, pierce ambushes/gates, and focus-fire charging waves
                // instead of fleeing backwards into a corner with 0 attacks (VIP remains strictly protected!).
                if vip_hp_r < 0.48 {
                    (PolicyStyle::RegroupHeal, true)
                } else if !spare_sb && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 6 || foe_len <= 3) {
                    (PolicyStyle::BossStrike, false)
                } else {
                    (PolicyStyle::Assault, false)
                }
            }
            PlayoutMode::Combat => {
                let dir_exit_closeout = inp.directive.active
                    && inp.directive.win_method == 1
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && (inp.directive.is_closeout(((inp.turn as usize) + 1 + step) as u16) || our_len <= 2);
                let dir_duel_closeout = inp.directive.active
                    && inp.directive.win_method == 2
                    && inp.directive.duel_target_slot != NONE
                    && (inp.directive.duel_target_slot as usize) < UNIT_SLOTS
                    && state.sim.units[inp.directive.duel_target_slot as usize].status == status::FIELD
                    && inp.directive.is_closeout(((inp.turn as usize) + 1 + step) as u16);
                let prefer_exit_win = (inp.exit_bonus_exp > inp.combat_bonus_exp
                    || (inp.directive.active && inp.directive.win_method == 1))
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.preferred_victory != 1;
                let esc_buf = (ctx.escape_turns_needed + 3).clamp(5, 16);
                let esc_emerg = (ctx.escape_turns_needed + 1).clamp(3, 10);
                if dir_exit_closeout && vip_hp_r >= 0.20 {
                    (PolicyStyle::Escape, true)
                } else if dir_duel_closeout && vip_hp_r >= 0.25 && (charging_enemies <= 2 || rem_left <= 6) {
                    (PolicyStyle::SpecialWin, false)
                } else if prefer_exit_win && rem_left <= esc_emerg && vip_hp_r >= 0.28 {
                    (PolicyStyle::Escape, true)
                } else if vip_hp_r < 0.54 {
                    (PolicyStyle::RegroupHeal, true)
                } else if prefer_exit_win
                    && (foe_len <= 1
                        || (!spare_sb && foe_len <= 2)
                        || (rem_left <= esc_buf && foe_len <= 4))
                {
                    (PolicyStyle::Escape, true)
                } else if !spare_sb && !prefer_exit_win && ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 3 || foe_len <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if mobile_foes == 0 {
                    (PolicyStyle::Assault, true)
                } else if charging_enemies > our_len + 2 {
                    (PolicyStyle::Phalanx, true)
                } else {
                    (PolicyStyle::Assault, true)
                }
            }
        }
        };

        let eff_esc_side = if active_mode == PlayoutMode::FortressHold
            && (style == PolicyStyle::Escape
                || (inp.exit_bonus_exp > inp.combat_bonus_exp && charging_enemies == 0 && vip_hp_r >= 0.72))
        {
            0
        } else {
            esc_side
        };

        let use_rec_shuttle = !in_beam_prefix
            && (active_mode == PlayoutMode::RecShuttleFarm
                || (active_mode == PlayoutMode::ExitHoldFarm
                    && !exit_hold_approach
                    && !exit_hold_release
                    && rem_left > exit_hold_release_buf + 2
                    && non_sb_foes == 0
                    && (ctx.total_team_hp_items == 0 || (!ctx.has_band_unit && !ctx.has_area_heal))
                    && !ctx.has_band_unit
                    && !ctx.has_area_heal
                    && !ctx.all_rec_coords.is_empty()));
        let mut plan = if use_rec_shuttle {
            crate::planner::farm::generate_rec_shuttle_turn(inp, &state.sim, ctx, rem_left, true)
        } else {
            crate::planner::candidates::generate_seed_plan_full_at_step(
                inp,
                &state.sim,
                ctx,
                style,
                sc_buf,
                flank_esc,
                eff_esc_side,
                state.triggered_switch_mask,
                spare_sb,
                step as u16,
            )
        };
        if plan.is_empty() {
            break;
        }
        let stride_u = (schedule.seq_stride as usize).max(1);
        let ov_slot = if style == PolicyStyle::Escape {
            ctx.exit_runner_slot(inp, &state.sim)
        } else if style == PolicyStyle::SpecialWin {
            ctx.special_runner_slot(inp, &state.sim, state.triggered_switch_mask)
        } else {
            ctx.leader_slot
        };
        if in_beam_prefix
            && (adj_step % stride_u) == 0
            && ov_slot != NONE
            && state.sim.units[ov_slot as usize].status == status::FIELD
        {
            let (raw_ovx, ovy) = schedule.vip_ov[beam_idx];
            if raw_ovx != 0xff && ovy != 0xff {
                let want_heal = (raw_ovx & 0x80) != 0;
                let ovx = raw_ovx & 0x7f;
                if let Some(v_idx) = plan.iter().position(|a| a.slot == ov_slot) {
                    let occupied = plan.iter().enumerate().any(|(i, a)| {
                        i != v_idx && a.dest_x == ovx && a.dest_y == ovy
                    });
                    if !occupied {
                        let tiles = crate::planner::candidates::reachable_tiles(
                            st,
                            &state.sim,
                            ov_slot,
                            &mut _ws.grid_buf,
                        );
                        if tiles.iter().any(|&(tx, ty)| tx as u8 == ovx && ty as u8 == ovy) {
                            let mut heal_tid: Option<u8> = None;
                            if want_heal {
                                let vu = &state.sim.units[ov_slot as usize];
                                let vo = state.sim.officer_of(ov_slot);
                                if vo.hp < max_hp(vo) {
                                    let mut cbuf = [0u8; TACTIC_COUNT];
                                    let clen = crate::engine::rules::castable_tactics_into(vo, vu.mp, &st.learn, &mut cbuf);
                                    heal_tid = cbuf[..clen]
                                        .iter()
                                        .copied()
                                        .filter(|&t| (24..=29).contains(&t))
                                        .max();
                                }
                            }
                            plan[v_idx] = if let Some(tid) = heal_tid {
                                DirectAction {
                                    slot: ov_slot,
                                    dest_x: ovx,
                                    dest_y: ovy,
                                    kind: DirectKind::Tactic,
                                    id: tid,
                                    target: ov_slot,
                                }
                            } else {
                                DirectAction {
                                    slot: ov_slot,
                                    dest_x: ovx,
                                    dest_y: ovy,
                                    kind: DirectKind::Wait,
                                    id: 0,
                                    target: NONE,
                                }
                            };
                        }
                    }
                }
            }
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
    let boss_hp_ratio = if ctx.boss_slot != NONE && ctx.init_boss_hp > 0 {
        if state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            (state.sim.officer_of(ctx.boss_slot).hp as f32) / (ctx.init_boss_hp as f32)
        } else {
            0.0
        }
    } else {
        enemy_hp_ratio
    };
    let boss_approach = if ctx.boss_slot != NONE && !inp.rout_victory_only {
        if state.sim.units[ctx.boss_slot as usize].status != status::FIELD {
            1.0f32
        } else {
            let bu0 = &start_state.sim.units[ctx.boss_slot as usize];
            let bu1 = &state.sim.units[ctx.boss_slot as usize];
            let mut init_d = 999usize;
            let mut end_d = 999usize;
            for &os in &ctx.tracked_ours {
                if ctx.is_vip(os) && ctx.tracked_ours.len() >= 2 {
                    continue;
                }
                if start_state.sim.units[os as usize].status == status::FIELD {
                    let ou0 = &start_state.sim.units[os as usize];
                    let d = manhattan(ou0.x as usize, ou0.y as usize, bu0.x as usize, bu0.y as usize);
                    if d < init_d {
                        init_d = d;
                    }
                }
                if state.sim.units[os as usize].status == status::FIELD {
                    let ou1 = &state.sim.units[os as usize];
                    let d = manhattan(ou1.x as usize, ou1.y as usize, bu1.x as usize, bu1.y as usize);
                    if d < end_d {
                        end_d = d;
                    }
                }
            }
            if init_d < 999 && end_d < 999 {
                let denom = (init_d.max(4)) as f32;
                (((init_d as f32) - (end_d as f32)) / denom).clamp(-0.35, 1.0)
            } else {
                0.0
            }
        }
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
        boss_hp_ratio,
        boss_raw_dmg: state.boss_hp_dealt_raw,
        boss_approach,
        ally_hp_ratio: state.end_avg_hp_ratio,
        vip_min_hp_ratio: state.vip_min_hp_ratio,
        weighted_exp: state.weighted_exp_gained,
        funnel_exp: state.funnel_exp_gained,
        max_escape_progress: max_esc_prog.max(state.escape_progress),
        final_escape_dist,
        items_used: state.items_used,
        switch_activated: state.switch_activated,
        duel_triggered: state.duel_triggered,
    };
    (res, state)
}

#[allow(clippy::too_many_arguments)]
pub fn run_scheduled_playout(
    start_state: &RolloutState,
    first_turn_actions: Option<&[DirectAction]>,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    schedule: PlayoutSchedule,
    max_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> PlayoutResult {
    run_scheduled_playout_with_state(start_state, first_turn_actions, inp, ctx, schedule, max_turns, seed, sc_buf, ws, sims_run).0
}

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
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> (PlayoutResult, RolloutState) {
    run_scheduled_playout_with_state(start_state, first_turn_actions, inp, ctx, PlayoutSchedule::single(mode), max_turns, seed, sc_buf, ws, sims_run)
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
    run_scheduled_playout(start_state, first_turn_actions, inp, ctx, PlayoutSchedule::single(mode), max_turns, seed, sc_buf, ws, sims_run)
}
