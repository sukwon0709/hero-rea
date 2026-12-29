//! Method 2 + Option 2 Rust Search Engine:
//!   Stage 0: Full-battle (up to 50 turns!) reinforcement/ambush/switch-aware macro playout
//!   Stage 1: Multi-turn real-engine lookahead over clean diverse styles
//!   Stage 2: Multi-turn (depth>=2 ALL units, depth=3 VIP) Unit-Level Coordinate Ascent on MAIN.EXE!
//!   Stage 3: 7-Seed Tactical Crit Safety + 5-to-7 Seed FULL-BATTLE (up to 50 turns!) Playout Evaluation!

use crate::engine::ai::*;
use crate::engine::types::*;
use crate::planner::candidates::*;
use crate::planner::context::*;
use crate::planner::nnue;
use crate::planner::playout::*;
use crate::planner::roles::*;
use crate::planner::sim::*;

/// Maps a PolicyStyle + escape flank flag to the matching full-battle PlayoutMode.
#[inline]
fn style_to_playout_mode(style: PolicyStyle, escape_committed: bool, flank_escape: bool, boss_rush: bool) -> PlayoutMode {
    if escape_committed || style == PolicyStyle::Escape {
        return if flank_escape {
            PlayoutMode::EscapeFlank
        } else {
            PlayoutMode::EscapeDirect
        };
    }
    if boss_rush || style == PolicyStyle::BossStrike {
        return PlayoutMode::BossRush;
    }
    match style {
        PolicyStyle::BaitSafe | PolicyStyle::RegroupHeal => PlayoutMode::Defense,
        PolicyStyle::ChokeHold => PlayoutMode::ChokeHold,
        PolicyStyle::RegroupVip => PlayoutMode::Regroup,
        _ => PlayoutMode::Combat,
    }
}

/// Evaluates a rollout leaf combining Lexicographic score + Phase 3 NNUE long-horizon value!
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
    if node.won_turn == 0 && node.vip_dead_turn == 0 && !escape_committed && nnue::IS_TRAINED {
        let win_p = nnue::evaluate_state(node, inp, ctx);
        sc += ((win_p - 0.5) as f64) * 14_000.0;
    }
    sc
}

/// Runs a 2-seed full-battle playout (ALL the way to `max_turns`, up to 50 turns!) for Stage 0 macro evaluation.
struct MacroSummary {
    wins: u8,
    non_exit_wins: u8,
    vip_deaths: u8,
    avg_deaths: f32,
    max_esc_prog: i32,
    avg_exp: f32,
}

fn eval_macro_mode_2seed(
    root: &RolloutState,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    mode: PlayoutMode,
    max_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> MacroSummary {
    let seeds = [seed, seed.wrapping_add(131_071)];
    let mut wins = 0u8;
    let mut non_exit_wins = 0u8;
    let mut vip_deaths = 0u8;
    let mut dead_sum = 0u32;
    let mut max_esc = 0i32;
    let mut exp_sum = 0.0f32;
    for &sd in &seeds {
        let r = run_full_battle_playout(root, None, inp, ctx, mode, max_turns, sd, sc_buf, ws, sims_run);
        if r.won {
            wins += 1;
            if !r.won_by_early_exit {
                non_exit_wins += 1;
            }
        }
        if r.vip_dead {
            vip_deaths += 1;
        }
        dead_sum += r.ally_deaths;
        if r.max_escape_progress > max_esc {
            max_esc = r.max_escape_progress;
        }
        exp_sum += r.weighted_exp;
    }
    MacroSummary {
        wins,
        non_exit_wins,
        vip_deaths,
        avg_deaths: (dead_sum as f32) * 0.5,
        max_esc_prog: max_esc,
        avg_exp: exp_sum * 0.5,
    }
}

use core::sync::atomic::{AtomicU32, Ordering};

/// Packed (map_id: u16 << 16 | last_turn: u16) for zero-unsafe sticky escape hysteresis.
static LAST_ESCAPE_LOCK: AtomicU32 = AtomicU32::new(0xffff_ffff);

/// Stage 0: TRUE Full-Battle (up to 50 turns!) reinforcement/ambush/switch-aware macro strategic directive.
fn decide_macro_directive(
    root: &RolloutState,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    sc_buf: &mut AiScratch,
    ws: &mut PlayoutWorkspace,
    sims_run: &mut u32,
) -> (MacroDirective, bool) {
    if inp.preferred_victory == 1 && ctx.escape_reachable {
        return (MacroDirective::Escape, false);
    }
    let our_cnt = ctx.tracked_ours.len();
    let rein_total: usize = inp.turn_reinforcements.iter().map(|r| r.spawn_count as usize).sum();
    let projected = ctx.init_enemy_count + rein_total;

    // Sticky ESCAPE hysteresis: reset on Turn 0 and require consecutive turn so it NEVER leaks across battles!
    if inp.turn == 0 {
        LAST_ESCAPE_LOCK.store(0xffff_ffff, Ordering::Relaxed);
    } else {
        let prev_lock = LAST_ESCAPE_LOCK.load(Ordering::Relaxed);
        if prev_lock != 0xffff_ffff {
            let prev_map = (prev_lock >> 16) as u16;
            let prev_turn = (prev_lock & 0xffff) as u16;
            if prev_map == inp.map_id
                && inp.turn == prev_turn.saturating_add(1)
                && ctx.escape_reachable
                && (projected >= (our_cnt * 2).max(12)
                    || (ctx.total_team_hp_items == 0 && projected >= our_cnt + 3)
                    || ctx.rem_turns <= ctx.escape_turns_needed + 4)
            {
                LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
                return (MacroDirective::Escape, false);
            }
        }
    }

    let has_rein = !inp.turn_reinforcements.is_empty();
    let has_boss_risk = ctx.boss_slot != NONE
        && !inp.rout_victory_only
        && (ctx.rem_turns <= ctx.finish_buffer + 12
            || ctx.pace_tight
            || (ctx.nearby_charging_enemies == 0 && ctx.pace_ratio >= 0.50))
        && (ctx.init_enemy_count <= 14 || ctx.pace_ratio >= 0.56);

    if !ctx.escape_reachable && !has_rein && !has_boss_risk {
        return (MacroDirective::Combat, false);
    }

    // TRUE Full-Battle Horizon: simulate ALL remaining turns (up to 50 turns, ZERO 16-turn truncation!)
    let max_turns = (ctx.rem_turns as usize).clamp(2, 50);
    let seed = 54321u32.wrapping_add((inp.turn as u32) * 67);

    let c_res = eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::Combat, max_turns, seed, sc_buf, ws, sims_run);
    let combat_hopeless = c_res.vip_deaths >= 2 || (c_res.non_exit_wins == 0 && (c_res.vip_deaths >= 1 || c_res.avg_deaths >= 3.0));

    let d_res = if c_res.non_exit_wins < 2 && ctx.escape_reachable {
        eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::Defense, max_turns, seed.wrapping_add(19), sc_buf, ws, sims_run)
    } else {
        MacroSummary {
            wins: c_res.wins,
            non_exit_wins: c_res.non_exit_wins,
            vip_deaths: c_res.vip_deaths,
            avg_deaths: c_res.avg_deaths,
            max_esc_prog: c_res.max_esc_prog,
            avg_exp: c_res.avg_exp,
        }
    };
    let d_hopeless = d_res.vip_deaths >= 2 || (d_res.non_exit_wins == 0 && (d_res.vip_deaths >= 1 || d_res.avg_deaths >= 3.0));

    let zero_items = ctx.total_team_hp_items == 0;
    let outnumbered = projected >= (if inp.rout_victory_only { 12 } else { 18 }).max(((our_cnt * 11) + 4) / 5);
    let no_combat_win = c_res.non_exit_wins == 0 && d_res.non_exit_wins == 0;
    let all_combat_hopeless = (combat_hopeless && d_hopeless)
        || (no_combat_win && (outnumbered || zero_items || ctx.rem_turns <= 18));

    if ctx.escape_reachable && all_combat_hopeless {
        let mut e_res = eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::EscapeFlank, max_turns, seed, sc_buf, ws, sims_run);
        let d_esc = eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::EscapeDirect, max_turns, seed, sc_buf, ws, sims_run);
        if d_esc.wins > e_res.wins || (d_esc.wins == e_res.wins && d_esc.vip_deaths < e_res.vip_deaths) {
            e_res = d_esc;
        }
        let escape_viable = e_res.wins > 0
            || (e_res.vip_deaths < c_res.vip_deaths.min(d_res.vip_deaths) && e_res.max_esc_prog >= 2)
            || (outnumbered && e_res.vip_deaths == 0 && e_res.max_esc_prog >= 2);
        if escape_viable {
            let next_rein = inp.turn_reinforcements.first().map_or(999i32, |r| r.turn as i32);
            if has_rein && next_rein - (inp.turn as i32) >= 3 && ctx.rem_turns >= ctx.escape_turns_needed + 6 {
                let fe = eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::FightThenEscape, max_turns, seed, sc_buf, ws, sims_run);
                if fe.wins >= e_res.wins && fe.vip_deaths == 0 && fe.avg_deaths <= e_res.avg_deaths && fe.avg_exp >= e_res.avg_exp + 60.0 {
                    return (MacroDirective::Combat, true);
                }
            }
            LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
            return (MacroDirective::Escape, false);
        }
    }

    if has_boss_risk && c_res.non_exit_wins < 2 {
        let b_res = eval_macro_mode_2seed(root, inp, ctx, PlayoutMode::BossRush, max_turns, seed, sc_buf, ws, sims_run);
        let max_b_dead = (our_cnt / 4).max(1) as f32;
        if b_res.wins > c_res.non_exit_wins && b_res.vip_deaths == 0 && b_res.avg_deaths <= max_b_dead && !ctx.safe_farm_allowed {
            return (MacroDirective::BossRush, false);
        }
    }

    (MacroDirective::Combat, false)
}

/// Adaptive closed-loop policy selector for lookahead turns 2..D based on live rollout state!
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
    if boss_rush || ctx.rem_turns - (depth_idx as i32) <= ctx.finish_buffer + 2 {
        return if ctx.boss_slot != NONE && !inp.rout_victory_only && node.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            PolicyStyle::BossStrike
        } else {
            PolicyStyle::Assault
        };
    }
    // Check live VIP HP & squad HP on the rollout state
    let mut vip_hp_r = 1.0f32;
    if ctx.leader_slot != NONE && node.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lo = node.sim.officer_of(ctx.leader_slot);
        vip_hp_r = (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32);
    }
    if vip_hp_r < 0.56 || node.end_avg_hp_ratio < 0.52 {
        return PolicyStyle::RegroupHeal;
    }
    if follow_style == PolicyStyle::BaitSafe && depth_idx >= 1 {
        // After baiting on Turn 1, counter-strike on Turns 2+ once enemies close in!
        return PolicyStyle::Assault;
    }
    if follow_style == PolicyStyle::RegroupHeal && vip_hp_r >= 0.78 && node.end_avg_hp_ratio >= 0.74 {
        return PolicyStyle::Phalanx;
    }
    follow_style
}

/// Evaluates a candidate Turn-1 plan with `lookahead_turns` adaptive closed-loop rollout on a given RNG seed.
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
    let mut node = step_full_turn(root, first_turn, inp, ctx, sc_buf, seed);
    *sims_run += 1;
    let mut spawned = [false; 64];
    for d in 1..lookahead_turns {
        if node.won_turn > 0 || node.vip_dead_turn > 0 {
            break;
        }
        let sim_turn_1 = (inp.turn as usize) + 1 + d;
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(&inp.st, &mut node.sim, rein);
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
        let next_plan = generate_seed_plan_with_escape(inp, &node.sim, ctx, next_style, sc_buf, flank_escape);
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

/// Stage 2 (THE METHOD 2 ENGINE — ZERO 1-TURN MYOPIA!): Unit-level Coordinate Ascent / Iterative Best Response
/// directly evaluated through the real `MAIN.EXE` turn simulator!
/// Evaluates EVERY non-VIP unit at `depth = 2` (exact Turn 1 + fast exact-physics Turn 2) and VIP at `depth = 3`
/// so 2-turn setups, gate switches, encirclements, and counter-charges are seen by EVERY unit!
#[allow(clippy::too_many_arguments)]
fn run_coordinate_ascent(
    root: &RolloutState,
    init_plan: &[DirectAction],
    style: PolicyStyle,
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
) -> (Vec<DirectAction>, f64) {
    let st = &inp.st;
    let enemy_slots = get_alive_enemies(&root.sim);
    let tm = compute_threat_map(st, &root.sim, &enemy_slots);

    // Precompute per-unit diverse candidates K=7 once from root state
    let goals: Vec<(usize, usize)> = if escape_committed && !inp.escape_coords.is_empty() {
        inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
    } else if style == PolicyStyle::RegroupVip
        && ctx.leader_slot != NONE
        && root.sim.units[ctx.leader_slot as usize].status == status::FIELD
    {
        let lu = &root.sim.units[ctx.leader_slot as usize];
        vec![(lu.x as usize, lu.y as usize)]
    } else if style == PolicyStyle::ChokeHold && !ctx.choke_coords.is_empty() {
        let mut safe_chokes: Vec<(usize, usize)> = ctx
            .choke_coords
            .iter()
            .copied()
            .filter(|&(cx, cy)| tm.cell_enemy_count[cy * st.width + cx] <= 2)
            .collect();
        if safe_chokes.is_empty() {
            safe_chokes = ctx.choke_coords.clone();
        }
        safe_chokes
    } else if (boss_rush || style == PolicyStyle::BossStrike) && ctx.boss_slot != NONE && root.sim.units[ctx.boss_slot as usize].status == status::FIELD {
        let bu = &root.sim.units[ctx.boss_slot as usize];
        vec![(bu.x as usize, bu.y as usize)]
    } else {
        enemy_slots.iter().map(|&es| (root.sim.units[es as usize].x as usize, root.sim.units[es as usize].y as usize)).collect()
    };
    let vip_escape_extra = if escape_committed && flank_escape && !goals.is_empty() {
        Some(build_escape_threat_cost(inp, &root.sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, ctx.total_team_hp_items == 0))
    } else {
        None
    };
    let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    for a in init_plan {
        let mt = root.sim.move_type_of(&root.sim.units[a.slot as usize]);
        if goal_maps[mt].is_none() && !goals.is_empty() {
            let mut m = distance_map_to_with_overrides(st, &root.sim.terrain_overrides, &goals, mt, false, vip_escape_extra.as_deref());
            let u = &root.sim.units[a.slot as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to_with_overrides(st, &root.sim.terrain_overrides, &goals, mt, true, vip_escape_extra.as_deref());
            }
            goal_maps[mt] = Some(m);
        }
    }

    let mut rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    if (style == PolicyStyle::RegroupHeal || ctx.total_team_hp_items <= 2) && !ctx.all_rec_coords.is_empty() {
        let mut safe_rec: Vec<(usize, usize)> = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(x, y)| tm.cell_enemy_count[y * st.width + x] == 0)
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
            for a in init_plan {
                let mt = root.sim.move_type_of(&root.sim.units[a.slot as usize]);
                if rec_maps[mt].is_none() {
                    rec_maps[mt] = Some(distance_map_to_with_overrides(st, &root.sim.terrain_overrides, &safe_rec, mt, false, None));
                }
            }
        }
    }

    // Active switch routing inside Coordinate Ascent too!
    let active_switch_rec = inp.treasures.iter().find(|tr| tr.is_switch);
    let active_switch = active_switch_rec.map(|tr| (tr.x as usize, tr.y as usize));
    let mut switch_slot = NONE;
    let mut switch_dist_map: Option<Vec<u16>> = None;
    if let (Some(tr), Some((swx, swy))) = (active_switch_rec, active_switch) {
        let mut best_d = 999usize;
        for a in init_plan {
            let u = &root.sim.units[a.slot as usize];
            let oid = u.officer as usize;
            let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
            if tr.who_officer != NONE_U16 && tr.who_officer != my_id {
                continue;
            }
            if tr.who_officer == NONE_U16 && ctx.is_vip(a.slot) {
                continue;
            }
            let d = manhattan(u.x as usize, u.y as usize, swx, swy);
            if d < best_d {
                best_d = d;
                switch_slot = a.slot;
            }
        }
        if switch_slot != NONE {
            let mt = root.sim.move_type_of(&root.sim.units[switch_slot as usize]);
            switch_dist_map = Some(distance_map_to_with_overrides(st, &root.sim.terrain_overrides, &[(swx, swy)], mt, false, None));
        }
    }

    let plan_slots: Vec<u8> = init_plan.iter().map(|a| a.slot).collect();
    let vip_goal_map = if ctx.leader_slot != NONE && root.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let vmt = root.sim.move_type_of(&root.sim.units[ctx.leader_slot as usize]);
        goal_maps[vmt].as_deref()
    } else {
        None
    };
    let role_plan = build_squad_role_plan(inp, &root.sim, ctx, &tm, style, &plan_slots, &enemy_slots, vip_goal_map);
    let escort_center = compute_vip_rear_anchor(st, &root.sim, ctx, &tm, &plan_slots, &enemy_slots);
    let mut vip_pos = None;
    let mut vip_hp_ratio = 1.0f32;
    if ctx.leader_slot != NONE && root.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &root.sim.units[ctx.leader_slot as usize];
        let lo = root.sim.officer_of(ctx.leader_slot);
        vip_pos = Some((lu.x as usize, lu.y as usize));
        vip_hp_ratio = (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32);
    }
    let focus_slot = if role_plan.focus_target != NONE {
        role_plan.focus_target
    } else {
        pick_focus_target(inp, &root.sim, ctx, &plan_slots, &role_plan.vip_pursuers, style)
    };

    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut vip_front_dist = 0xffffu16;
    for a in init_plan {
        if !ctx.is_vip(a.slot) {
            let u = &root.sim.units[a.slot as usize];
            let mt = root.sim.move_type_of(u);
            if let Some(ref gm) = goal_maps[mt] {
                let d = gm[u.y as usize * st.width + u.x as usize];
                if d < vip_front_dist {
                    vip_front_dist = d;
                }
            }
        }
    }
    let mut unit_cands: Vec<(u8, Vec<DirectAction>)> = Vec::with_capacity(init_plan.len());
    for a in init_plan {
        let mt = root.sim.move_type_of(&root.sim.units[a.slot as usize]);
        let uctx = UnitGenCtx {
            goal_dist: goal_maps[mt].as_deref(),
            rec_dist: rec_maps[mt].as_deref(),
            switch_dist: if a.slot == switch_slot { switch_dist_map.as_deref() } else { None },
            switch_target: if a.slot == switch_slot { active_switch } else { None },
            escort_center,
            vip_pos,
            vip_hp_ratio,
            vip_front_dist,
            bait_slot: NONE,
            focus_slot,
            vip_threateners: &role_plan.vip_pursuers,
            role_plan: &role_plan,
        };
        let k_lim = if ctx.is_vip(a.slot) { 11 } else { 7 };
        let raw = generate_unit_candidates(
            inp,
            &root.sim,
            ctx,
            &tm,
            style,
            a.slot,
            &uctx,
            &mut grid_buf,
            k_lim,
        );
        let mut acts: Vec<DirectAction> = raw.into_iter().map(|c| c.action).collect();
        if !acts.contains(a) {
            acts.push(*a);
        }
        unit_cands.push((a.slot, acts));
    }

    // Order coordinate ascent passes: VIP first, then combat frontliners, then supports
    unit_cands.sort_by_key(|(s, _)| {
        let vip = ctx.is_vip(*s);
        let cls = root.sim.officer_of(*s).cls;
        if vip { 0u8 } else if cls == CLASS_BAND || cls == CLASS_SUPPLY { 2u8 } else { 1u8 }
    });

    let pmode = style_to_playout_mode(style, escape_committed, flank_escape, boss_rush);

    // Multi-seed exact-Turn-1 + fast-exact-physics Turn 2..D evaluator (fixes 1-turn myopia for EVERY unit!)
    let eval_plan_depth = |plan: &[DirectAction], depth: usize, sc_buf: &mut AiScratch, ws: &mut PlayoutWorkspace, sims_run: &mut u32| -> f64 {
        let mut sum = 0.0f64;
        let mut worst = f64::INFINITY;
        for &sd in seeds {
            let sc = if depth <= 1 {
                let node = step_full_turn(root, plan, inp, ctx, sc_buf, sd);
                *sims_run += 1;
                eval_leaf(&node, inp, ctx, escape_committed, safe_farm_mode, boss_rush)
            } else if safe_farm_mode {
                eval_plan_lookahead(
                    root,
                    plan,
                    style,
                    inp,
                    ctx,
                    escape_committed,
                    flank_escape,
                    safe_farm_mode,
                    boss_rush,
                    depth,
                    sd,
                    sc_buf,
                    sims_run,
                ).0
            } else {
                let (_, leaf) = run_full_battle_playout_with_state(
                    root,
                    Some(plan),
                    inp,
                    ctx,
                    pmode,
                    depth,
                    sd,
                    sc_buf,
                    ws,
                    sims_run,
                );
                eval_leaf(&leaf, inp, ctx, escape_committed, safe_farm_mode, boss_rush)
            };
            sum += sc;
            if sc < worst {
                worst = sc;
            }
        }
        let mean = sum / (seeds.len() as f64);
        mean * 0.65 + worst * 0.35
    };

    // Depth >= 2 for EVERY non-VIP unit, Depth = 3 for VIP!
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
            let is_vip_slot = ctx.is_vip(*slot);
            let eval_d = if is_vip_slot { vip_ca_depth } else { unit_ca_depth };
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

    // Emergency 2-Unit Joint Rescue if VIP still dies on Turn 1..3 in best_plan!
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
                                best_score = sc;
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

    (best_plan, best_score)
}

/// Multi-seed closed-loop Monte Carlo CVaR verification (7 seeds, upgrading to 11 on VIP crit-cliffs!).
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
) -> (f64, u32, f32, i32, u8) {
    let mut scores = Vec::with_capacity(seeds.len());
    let mut vip_dead_cnt = 0u32;
    let mut min_vip_hp = 1.0f32;
    let mut exp_sum = 0.0f32;
    let mut win_sum = 0.0f32;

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
        if leaf.won_turn > 0 && leaf.vip_dead_turn == 0 {
            win_sum += 1.0;
        } else if leaf.vip_dead_turn == 0 {
            win_sum += if nnue::IS_TRAINED {
                nnue::evaluate_state(&leaf, inp, ctx)
            } else {
                0.5
            };
        }
    }

    scores.sort_by(|a, b| a.total_cmp(b));
    let n = scores.len() as f64;
    let mean = scores.iter().sum::<f64>() / n;
    let cvar_k = scores.len().min(2);
    let cvar = scores[..cvar_k].iter().sum::<f64>() / (cvar_k as f64);
    let combined = if vip_dead_cnt > 0 {
        cvar - (vip_dead_cnt as f64) * 3_000_000.0
    } else {
        mean * 0.72 + cvar * 0.28
    };
    let win_pct = ((win_sum / (seeds.len() as f32)) * 100.0).clamp(0.0, 100.0).round() as u8;
    let avg_exp = (exp_sum / (seeds.len() as f32)).round() as i32;
    (combined, vip_dead_cnt, min_vip_hp, avg_exp, win_pct)
}

/// Main Rust/WASM Planner Entry Point.
pub fn plan_direct_turn(inp: &PlannerInput) -> PlannerOutput {
    let st = &inp.st;
    let mut sc_buf = AiScratch::new(st.width * st.height);
    let ctx = build_battle_ctx(inp);
    let mut sims_run = 0u32;

    if ctx.tracked_ours.is_empty() {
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

    // Stage 0: TRUE Full-Battle (up to 50 turns!) reinforcement/ambush/switch-aware macro playout
    let (mut macro_dir, fight_then_escape_deferred) =
        decide_macro_directive(&root, inp, &ctx, &mut sc_buf, &mut ws, &mut sims_run);
    let boss_rush = macro_dir == MacroDirective::BossRush;

    // Build clean diverse seed portfolio
    let mut styles = vec![
        PolicyStyle::Phalanx,
        PolicyStyle::Assault,
        PolicyStyle::BaitSafe,
        PolicyStyle::RegroupHeal,
    ];
    if ctx.boss_slot != NONE
        && !inp.rout_victory_only
        && (boss_rush
            || ctx.boss_actively_charging
            || ctx.pace_tight
            || ctx.pace_ratio >= 0.54
            || (ctx.nearby_charging_enemies == 0 && ctx.avg_squad_hp_ratio >= 0.76)
            || ctx.rem_turns <= ctx.finish_buffer + 10
            || ctx.init_enemy_count <= 7)
    {
        styles.push(PolicyStyle::BossStrike);
    }
    if !ctx.choke_coords.is_empty()
        && ctx.nearby_charging_enemies >= 2
        && (ctx.total_team_hp_items == 0 || ctx.init_enemy_count >= ctx.tracked_ours.len() + 3)
    {
        styles.push(PolicyStyle::ChokeHold);
    }
    if ctx.split_army && macro_dir != MacroDirective::Escape {
        styles.push(PolicyStyle::RegroupVip);
    }
    if ctx.safe_farm_allowed && macro_dir != MacroDirective::Escape && !boss_rush {
        styles.push(PolicyStyle::SafeFarm);
    }

    let base_seed = 98765u32.wrapping_add((inp.turn as u32) * 31);
    let second_seed = 424242u32.wrapping_add((inp.turn as u32) * 131);
    let lookahead_turns = if ctx.rem_turns <= 1 {
        1
    } else if ctx.tracked_ours.len() >= 9 {
        3.min(ctx.rem_turns as usize)
    } else {
        4.min(ctx.rem_turns as usize)
    };

    // Stage 1: 2-Seed CVaR Adaptive Closed-Loop 3-4 Turn Lookahead (eliminates 1-seed crit/dodge overfitting!)
    let mut candidates: Vec<(PolicyStyle, bool, Vec<DirectAction>, f64, RolloutState)> = Vec::new();
    for &style in &styles {
        let plan = generate_seed_plan(inp, &inp.sim, &ctx, style, &mut sc_buf);
        if plan.is_empty() {
            continue;
        }
        if candidates.iter().any(|(_, _, p, _, _)| p == &plan) {
            continue;
        }
        let is_farm = style == PolicyStyle::SafeFarm;
        let (sc1, leaf1) = eval_plan_lookahead(
            &root,
            &plan,
            style,
            inp,
            &ctx,
            false,
            true,
            is_farm,
            boss_rush,
            lookahead_turns,
            base_seed,
            &mut sc_buf,
            &mut sims_run,
        );
        let (sc2, leaf2) = eval_plan_lookahead(
            &root,
            &plan,
            style,
            inp,
            &ctx,
            false,
            true,
            is_farm,
            boss_rush,
            lookahead_turns,
            second_seed,
            &mut sc_buf,
            &mut sims_run,
        );
        let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
        let rep_leaf = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 {
            leaf2
        } else {
            leaf1
        };
        candidates.push((style, true, plan, cvar_sc, rep_leaf));
    }

    let all_combat_kills_vip = !candidates.is_empty() && candidates.iter().all(|(_, _, _, _, l)| l.vip_dead_turn > 0);
    let any_combat_wins = candidates.iter().any(|(_, _, _, _, l)| l.won_turn > 0 && !l.won_by_early_exit && l.vip_dead_turn == 0);
    let mut escape_committed = ctx.escape_reachable
        && (inp.preferred_victory == 1
            || (macro_dir == MacroDirective::Escape && !any_combat_wins)
            || all_combat_kills_vip
            || (ctx.tracked_ours.len() == 1 && !any_combat_wins));

    if escape_committed && !inp.escape_coords.is_empty() {
        let esc_plan = generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, true);
        let mut esc_cands: Vec<(PolicyStyle, bool, Vec<DirectAction>, f64, RolloutState)> = Vec::new();
        if !esc_plan.is_empty() {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &esc_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                base_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let (sc2, leaf2) = eval_plan_lookahead(
                &root,
                &esc_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, true, esc_plan, cvar_sc, rep));
        }
        // Dual-Path ESCAPE: also evaluate pure shortest-path Direct Sprint (`flank_escape = false`) across ALL lookahead turns
        // so the simulator picks direct breakout when flanking loops away from narrow exits and flanking when boxed in!
        let esc_direct = generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, false);
        if !esc_direct.is_empty() && !esc_cands.iter().any(|(_, _, p, _, _)| p == &esc_direct) {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &esc_direct,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                false,
                false,
                false,
                lookahead_turns,
                base_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let (sc2, leaf2) = eval_plan_lookahead(
                &root,
                &esc_direct,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                false,
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, false, esc_direct, cvar_sc, rep));
        }
        let rh_plan = generate_seed_plan(inp, &inp.sim, &ctx, PolicyStyle::RegroupHeal, &mut sc_buf);
        if !rh_plan.is_empty() && !esc_cands.iter().any(|(_, _, p, _, _)| p == &rh_plan) {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &rh_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                base_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let (sc2, leaf2) = eval_plan_lookahead(
                &root,
                &rh_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, true, rh_plan, cvar_sc, rep));
        }
        let ph_plan = generate_seed_plan(inp, &inp.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf);
        if !ph_plan.is_empty() && !esc_cands.iter().any(|(_, _, p, _, _)| p == &ph_plan) {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &ph_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                base_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let (sc2, leaf2) = eval_plan_lookahead(
                &root,
                &ph_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                true,
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, true, ph_plan, cvar_sc, rep));
        }
        let all_esc_kill_vip = esc_cands.is_empty() || esc_cands.iter().all(|(_, _, _, _, l)| l.vip_dead_turn > 0);
        if all_esc_kill_vip && !all_combat_kills_vip && inp.preferred_victory != 1 {
            // Never commit suicide into an escape ambush when combat keeps VIP alive!
            escape_committed = false;
            LAST_ESCAPE_LOCK.store(0xffff_ffff, Ordering::Relaxed);
        } else if !esc_cands.is_empty() {
            LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
            candidates = esc_cands;
        }
    }

    candidates.sort_by(|a, b| b.3.total_cmp(&a.3));

    // Stage 2: TRUE Unit-Level Coordinate Ascent + 2-Unit Emergency Rescue on top 2 plans!
    let ca_seeds = [base_seed, second_seed];
    let ca_rounds = if ctx.tracked_ours.len() <= 8 { 2 } else { 1 };
    let mut finalists: Vec<(PolicyStyle, bool, Vec<DirectAction>, f64)> = Vec::new();

    for i in 0..candidates.len().min(4) {
        let (style, flank_esc, ref plan, sc, _) = candidates[i];
        finalists.push((style, flank_esc, plan.clone(), sc));
    }
    if !escape_committed
        && !finalists.iter().any(|(s, _, _, _)| matches!(s, PolicyStyle::Assault | PolicyStyle::Phalanx | PolicyStyle::BossStrike))
    {
        if let Some((style, flank_esc, plan, sc, _)) = candidates
            .iter()
            .find(|(s, _, _, _, _)| matches!(s, PolicyStyle::Assault | PolicyStyle::Phalanx | PolicyStyle::BossStrike))
        {
            finalists.push((*style, *flank_esc, plan.clone(), *sc));
        }
    }
    for i in 0..candidates.len().min(2) {
        let (style, flank_esc, ref plan, _, _) = candidates[i];
        let is_farm = style == PolicyStyle::SafeFarm && !escape_committed;
        let (improved, _) = run_coordinate_ascent(
            &root,
            plan,
            style,
            inp,
            &ctx,
            escape_committed,
            flank_esc,
            is_farm,
            boss_rush,
            &ca_seeds,
            ca_rounds,
            &mut sc_buf,
            &mut ws,
            &mut sims_run,
        );
        if !finalists.iter().any(|(_, _, p, _)| p == &improved) {
            let (l1, _) = eval_plan_lookahead(
                &root,
                &improved,
                style,
                inp,
                &ctx,
                escape_committed,
                flank_esc,
                is_farm,
                boss_rush,
                lookahead_turns,
                base_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let (l2, _) = eval_plan_lookahead(
                &root,
                &improved,
                style,
                inp,
                &ctx,
                escape_committed,
                flank_esc,
                is_farm,
                boss_rush,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let l_sc = ((l1 + l2) * 0.5) * 0.65 + l1.min(l2) * 0.35;
            finalists.push((style, flank_esc, improved, l_sc));
        }
    }

    // Stage 3: 7-Seed Turn 1-2 Tactical Crit Safety + 5-to-7 Seed TRUE FULL-BATTLE (up to 50 turns!) Playout Evaluation!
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
        seeds_7[0],
        seeds_7[1],
        seeds_7[2],
        seeds_7[3],
        seeds_7[4],
        seeds_7[5],
        seeds_7[6],
        867530u32.wrapping_add(t * 71),
        919191u32.wrapping_add(t * 193),
        135791u32.wrapping_add(t * 23),
        246802u32.wrapping_add(t * 41),
    ];
    let verify_turns = if escape_committed && ctx.tracked_ours.len() <= 8 {
        3usize.min(lookahead_turns)
    } else {
        2usize.min(lookahead_turns)
    };
    let full_horizon = (ctx.rem_turns as usize).clamp(1, 50);
    let has_untriggered_switch = inp.treasures.iter().any(|tr| tr.is_switch);

    struct FinalistEval {
        idx: usize,
        full_score: f64,
        mc_sc: f64,
        v_dead: u32,
        min_vhp: f32,
        exp_g: i32,
        win_pct: u8,
        full_wins: u32,
        full_seeds_run: u32,
        full_non_exit_wins: u32,
        full_vip_dead: u32,
        full_vip_alive_turns_sum: u32,
        full_vip_min_hp_sum: f32,
        full_vip_worst_hp: f32,
        full_ally_deaths: u32,
        full_won_turn_sum: u32,
        full_foe_hp_sum: f32,
        full_foe_left_sum: usize,
        full_ally_hp_sum: f32,
        full_esc_dist_sum: u32,
        full_switch_hits: u32,
        full_exp_sum: f32,
        tactical_sc: f64,
    }

    let compute_finalist_score = |fe: &FinalistEval, style: PolicyStyle, esc_comm: bool| -> f64 {
        let k = (fe.full_seeds_run.max(1)) as f64;
        let win_rate = (fe.full_wins as f64) / k;
        let non_exit_rate = (fe.full_non_exit_wins as f64) / k;
        let vip_surv_rate = (fe.full_seeds_run.saturating_sub(fe.full_vip_dead) as f64) / k;
        let vip_horizon_ratio = (fe.full_vip_alive_turns_sum as f64) / (k * (full_horizon.max(1) as f64));
        let avg_vip_min_hp = (fe.full_vip_min_hp_sum as f64) / k;
        let worst_vip_hp = fe.full_vip_worst_hp as f64;
        let avg_deaths = (fe.full_ally_deaths as f64) / k;
        let avg_won_turn = if fe.full_wins > 0 {
            (fe.full_won_turn_sum as f64) / (fe.full_wins as f64)
        } else {
            full_horizon as f64
        };
        let avg_foe_hp = (fe.full_foe_hp_sum as f64) / k;
        let avg_foe_left = (fe.full_foe_left_sum as f64) / k;
        let avg_ally_hp = (fe.full_ally_hp_sum as f64) / k;
        let avg_esc_dist = (fe.full_esc_dist_sum as f64) / k;
        let switch_rate = (fe.full_switch_hits as f64) / k;
        let avg_full_exp = (fe.full_exp_sum as f64) / k;

        // Tier 0A: Turn 1-2 Crit Safety (hard gate!)
        if fe.v_dead > 0 {
            return -5_000_000.0 * (fe.v_dead as f64)
                + win_rate * 1_200_000.0
                + vip_surv_rate * 500_000.0
                + vip_horizon_ratio * 300_000.0
                + fe.mc_sc * 0.25;
        }

        // Clean Lexicographic Hierarchy:
        //   Tier 0B: Real 50-turn Full-Battle Win Rate (+2,400,000) — ALWAYS #1!
        //   Tier 0C: When win_rate == 0:
        //     - Active onslaught (charging enemies / escape): VIP survival (+950K) & capped-25t horizon (+850K) = +1.8M
        //       strictly dominates chip damage (+380K) so survival/onslaught maps NEVER sacrifice VIP early!
        //     - Passive garrison (0 charging enemies): real damage progress (+1,050K) dominates, and VIP survival
        //       credit scales strictly with `damage_progress` (ZERO free bonus for 0-damage timeout stalling!).
        let damage_progress = (1.0 - avg_foe_hp).clamp(0.0, 1.0);
        let active_onslaught = esc_comm || ctx.nearby_charging_enemies > 0;
        let horizon_cap = (full_horizon.min(25).max(1)) as f64;
        let avg_vip_alive_turns = (fe.full_vip_alive_turns_sum as f64) / k;
        let vip_horizon_capped = (avg_vip_alive_turns.min(horizon_cap)) / horizon_cap;

        let mut sc = win_rate * 2_400_000.0;
        if win_rate > 0.0 {
            sc += vip_surv_rate * 450_000.0 + vip_horizon_ratio * 250_000.0;
            // Pure 100%-win tiebreaker: when multiple finalists already win 100% (e.g. NPC escort / survive stages),
            // prefer keeping VIP safely buffered over gambling VIP down to crit range for extra EXP!
            if win_rate >= 0.99 {
                sc += avg_vip_min_hp * 55_000.0;
                if worst_vip_hp < 0.35 {
                    sc -= (0.35 - worst_vip_hp) * 110_000.0;
                }
            }
        } else if active_onslaught {
            sc += vip_surv_rate * 950_000.0 + vip_horizon_capped * 850_000.0;
        } else {
            sc += damage_progress * (vip_surv_rate * 320_000.0 + vip_horizon_ratio * 180_000.0);
        }
        if esc_comm {
            if avg_esc_dist < 500.0 {
                sc -= avg_esc_dist * 38_000.0;
            }
        } else {
            sc += non_exit_rate * 200_000.0;
        }

        // Tier 1: Real Full-Battle Enemy Damage, Ally Survival, Tempo, & Switch Progress!
        let death_w = if win_rate > 0.0 || esc_comm { 65_000.0 } else { 26_000.0 };
        sc -= avg_deaths * death_w;
        let is_safe_farm = style == PolicyStyle::SafeFarm && !esc_comm && ctx.safe_farm_allowed;
        if win_rate > 0.0 && !(is_safe_farm && win_rate >= 0.99 && ctx.rem_turns > 6) {
            sc -= avg_won_turn * 1_600.0;
        }
        if win_rate < 0.99 && !esc_comm {
            let dmg_w = if active_onslaught { 380_000.0 } else { 1_050_000.0 };
            let left_w = if active_onslaught { 16_000.0 } else { 34_000.0 };
            sc += damage_progress * dmg_w;
            sc -= avg_foe_left * left_w;
            sc += avg_ally_hp * 55_000.0;
        }
        if has_untriggered_switch {
            sc += switch_rate * 160_000.0;
        }

        // Tier 2: Short-term Turn 1-4 Tactical Precision Tiebreaker
        let tac_w = if win_rate > 0.0 { 0.35 } else { 0.65 };
        sc += fe.tactical_sc * tac_w;

        // Tier 3: Real Full-Battle EXP Growth (zero stalling because Tier 0B demands real wins!)
        sc += avg_full_exp * 35.0;
        if is_safe_farm && win_rate >= 0.99 && avg_deaths < 0.05 {
            sc += (fe.exp_g as f64) * 60.0;
        }
        sc
    };

    let mut evals: Vec<FinalistEval> = Vec::with_capacity(finalists.len());
    let base_playout_seeds = 5usize;

    for (idx, (style, flank_esc, plan, lookahead_sc)) in finalists.iter().enumerate() {
        let is_farm = *style == PolicyStyle::SafeFarm && !escape_committed;
        let (mut mc_sc, mut v_dead, min_vhp, mut exp_g, _) = verify_multi_seed(
            &root,
            plan,
            *style,
            inp,
            &ctx,
            escape_committed,
            *flank_esc,
            is_farm,
            boss_rush,
            verify_turns,
            &seeds_7,
            &mut sc_buf,
            &mut sims_run,
        );
        if v_dead == 0 && min_vhp < 0.45 {
            let res11 = verify_multi_seed(
                &root,
                plan,
                *style,
                inp,
                &ctx,
                escape_committed,
                *flank_esc,
                is_farm,
                boss_rush,
                verify_turns,
                &seeds_11,
                &mut sc_buf,
                &mut sims_run,
            );
            mc_sc = res11.0;
            v_dead = res11.1;
            exp_g = res11.3;
        }
        let tactical_sc = if v_dead > 0 {
            mc_sc
        } else {
            (*lookahead_sc) * 0.45 + mc_sc * 0.55
        };

        let mut fe = FinalistEval {
            idx,
            full_score: f64::NEG_INFINITY,
            mc_sc,
            v_dead,
            min_vhp,
            exp_g,
            win_pct: 0,
            full_wins: 0,
            full_seeds_run: 0,
            full_non_exit_wins: 0,
            full_vip_dead: 0,
            full_vip_alive_turns_sum: 0,
            full_vip_min_hp_sum: 0.0,
            full_vip_worst_hp: 1.0,
            full_ally_deaths: 0,
            full_won_turn_sum: 0,
            full_foe_hp_sum: 0.0,
            full_foe_left_sum: 0,
            full_ally_hp_sum: 0.0,
            full_esc_dist_sum: 0,
            full_switch_hits: 0,
            full_exp_sum: 0.0,
            tactical_sc,
        };

        let pmode = style_to_playout_mode(*style, escape_committed, *flank_esc, boss_rush);
        for &sd in &seeds_7[..base_playout_seeds] {
            let r = run_full_battle_playout(
                &root,
                Some(plan),
                inp,
                &ctx,
                pmode,
                full_horizon,
                sd,
                &mut sc_buf,
                &mut ws,
                &mut sims_run,
            );
            fe.full_seeds_run += 1;
            if r.won {
                fe.full_wins += 1;
                if !r.won_by_early_exit {
                    fe.full_non_exit_wins += 1;
                }
                fe.full_won_turn_sum += r.won_turn as u32;
            }
            if r.vip_dead {
                fe.full_vip_dead += 1;
                fe.full_vip_alive_turns_sum += r.vip_dead_turn as u32;
                fe.full_vip_worst_hp = 0.0;
            } else {
                fe.full_vip_alive_turns_sum += full_horizon as u32;
                fe.full_vip_min_hp_sum += r.vip_min_hp_ratio;
                if r.vip_min_hp_ratio < fe.full_vip_worst_hp {
                    fe.full_vip_worst_hp = r.vip_min_hp_ratio;
                }
            }
            fe.full_ally_deaths += r.ally_deaths;
            fe.full_foe_hp_sum += r.enemy_hp_ratio;
            fe.full_foe_left_sum += r.enemies_left;
            fe.full_ally_hp_sum += r.ally_hp_ratio;
            fe.full_esc_dist_sum += (r.final_escape_dist.min(500)) as u32;
            if r.switch_activated {
                fe.full_switch_hits += 1;
            }
            fe.full_exp_sum += r.weighted_exp;
        }
        fe.full_score = compute_finalist_score(&fe, *style, escape_committed);
        fe.win_pct = (((fe.full_wins as f32) / (fe.full_seeds_run.max(1) as f32)) * 100.0).round() as u8;
        evals.push(fe);
    }

    // Statistical Tie-Breaker Upgrade: if top 2 finalists are close in win rate or VIP is in danger,
    // extend BOTH top finalists from 5 -> 7 full-battle seeds!
    evals.sort_by(|a, b| b.full_score.total_cmp(&a.full_score));
    if evals.len() >= 2 {
        let close_wins = evals[0].full_wins.abs_diff(evals[1].full_wins) <= 1;
        let risky_vip = evals[0].min_vhp < 0.45 || evals[0].full_vip_dead > 0;
        if close_wins || risky_vip {
            for k in 0..2 {
                let fidx = evals[k].idx;
                let (style, flank_esc, ref plan, _) = finalists[fidx];
                let pmode = style_to_playout_mode(style, escape_committed, flank_esc, boss_rush);
                for &sd in &seeds_7[base_playout_seeds..] {
                    let r = run_full_battle_playout(
                        &root,
                        Some(plan),
                        inp,
                        &ctx,
                        pmode,
                        full_horizon,
                        sd,
                        &mut sc_buf,
                        &mut ws,
                        &mut sims_run,
                    );
                    evals[k].full_seeds_run += 1;
                    if r.won {
                        evals[k].full_wins += 1;
                        if !r.won_by_early_exit {
                            evals[k].full_non_exit_wins += 1;
                        }
                        evals[k].full_won_turn_sum += r.won_turn as u32;
                    }
                    if r.vip_dead {
                        evals[k].full_vip_dead += 1;
                        evals[k].full_vip_alive_turns_sum += r.vip_dead_turn as u32;
                        evals[k].full_vip_worst_hp = 0.0;
                    } else {
                        evals[k].full_vip_alive_turns_sum += full_horizon as u32;
                        evals[k].full_vip_min_hp_sum += r.vip_min_hp_ratio;
                        if r.vip_min_hp_ratio < evals[k].full_vip_worst_hp {
                            evals[k].full_vip_worst_hp = r.vip_min_hp_ratio;
                        }
                    }
                    evals[k].full_ally_deaths += r.ally_deaths;
                    evals[k].full_foe_hp_sum += r.enemy_hp_ratio;
                    evals[k].full_foe_left_sum += r.enemies_left;
                    evals[k].full_ally_hp_sum += r.ally_hp_ratio;
                    evals[k].full_esc_dist_sum += (r.final_escape_dist.min(500)) as u32;
                    if r.switch_activated {
                        evals[k].full_switch_hits += 1;
                    }
                    evals[k].full_exp_sum += r.weighted_exp;
                }
                evals[k].full_score = compute_finalist_score(&evals[k], style, escape_committed);
                evals[k].win_pct = (((evals[k].full_wins as f32) / (evals[k].full_seeds_run.max(1) as f32)) * 100.0).round() as u8;
            }
            evals.sort_by(|a, b| b.full_score.total_cmp(&a.full_score));
        }
    }

    let best_eval = &evals[0];
    let best_idx = best_eval.idx;
    let best_full_wins = best_eval.full_wins;
    let best_full_vip_dead = best_eval.full_vip_dead;
    let mut best_final_sc = best_eval.mc_sc;
    let mut best_v_dead = best_eval.v_dead;
    let mut best_exp = best_eval.exp_g;
    let mut best_win_pct = best_eval.win_pct;

    let (mut win_style, mut win_flank_esc, mut win_actions, _) = finalists.swap_remove(best_idx);

    // Stage 3A: 0%-Combat -> Escape Rescue Fallback!
    // If Stage 0 chose Combat (e.g. 1 lucky 2-seed roll), yet Stage 3's 5-7 seed full-battle verification
    // proved 0% Combat win rate while an exit is reachable, check EscapeFlank/EscapeDirect on the same 5 seeds
    // and switch cleanly when Escape wins reliably (>=60% win rate, 0 Turn 1-2 VIP deaths)!
    if !escape_committed
        && !fight_then_escape_deferred
        && ctx.escape_reachable
        && !inp.escape_coords.is_empty()
        && best_full_wins == 0
    {
        let mut best_esc: Option<(bool, Vec<DirectAction>, f64, u32, i32, u32, u32)> = None;
        for &flank in &[true, false] {
            let plan = generate_seed_plan_with_escape(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf, flank);
            if plan.is_empty() {
                continue;
            }
            let (e_mc_sc, e_v_dead, _, e_exp, _) = verify_multi_seed(
                &root,
                &plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                flank,
                false,
                false,
                verify_turns,
                &seeds_7,
                &mut sc_buf,
                &mut sims_run,
            );
            if e_v_dead > 0 {
                continue;
            }
            let pmode = if flank { PlayoutMode::EscapeFlank } else { PlayoutMode::EscapeDirect };
            let mut e_wins = 0u32;
            let mut e_vip_dead = 0u32;
            for &sd in &seeds_7[..base_playout_seeds] {
                let r = run_full_battle_playout(
                    &root,
                    Some(&plan),
                    inp,
                    &ctx,
                    pmode,
                    full_horizon,
                    sd,
                    &mut sc_buf,
                    &mut ws,
                    &mut sims_run,
                );
                if r.won {
                    e_wins += 1;
                }
                if r.vip_dead {
                    e_vip_dead += 1;
                }
            }
            let takes_win = e_wins >= 3 && (e_vip_dead == 0 || e_vip_dead < best_full_vip_dead);
            if takes_win {
                let better = best_esc.as_ref().map_or(true, |b| {
                    e_wins > b.5 || (e_wins == b.5 && (e_vip_dead < b.6 || (e_vip_dead == b.6 && e_mc_sc > b.2)))
                });
                if better {
                    best_esc = Some((flank, plan, e_mc_sc, e_v_dead, e_exp, e_wins, e_vip_dead));
                }
            }
        }
        if let Some((flank, mut plan, mut e_mc_sc, mut e_v_dead, mut e_exp, mut e_wins, _)) = best_esc {
            let (ca_plan, _) = run_coordinate_ascent(
                &root,
                &plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
                true,
                flank,
                false,
                false,
                &ca_seeds,
                1,
                &mut sc_buf,
                &mut ws,
                &mut sims_run,
            );
            if ca_plan != plan {
                let (c_mc, c_vd, _, c_exp, _) = verify_multi_seed(
                    &root,
                    &ca_plan,
                    PolicyStyle::Escape,
                    inp,
                    &ctx,
                    true,
                    flank,
                    false,
                    false,
                    verify_turns,
                    &seeds_7,
                    &mut sc_buf,
                    &mut sims_run,
                );
                if c_vd == 0 {
                    let pmode = if flank { PlayoutMode::EscapeFlank } else { PlayoutMode::EscapeDirect };
                    let mut c_wins = 0u32;
                    for &sd in &seeds_7[..base_playout_seeds] {
                        if run_full_battle_playout(&root, Some(&ca_plan), inp, &ctx, pmode, full_horizon, sd, &mut sc_buf, &mut ws, &mut sims_run).won {
                            c_wins += 1;
                        }
                    }
                    if c_wins > e_wins || (c_wins == e_wins && c_mc > e_mc_sc) {
                        plan = ca_plan;
                        e_mc_sc = c_mc;
                        e_v_dead = c_vd;
                        e_exp = c_exp;
                        e_wins = c_wins;
                    }
                }
            }
            escape_committed = true;
            macro_dir = MacroDirective::Escape;
            LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
            win_style = PolicyStyle::Escape;
            win_flank_esc = flank;
            win_actions = plan;
            best_final_sc = e_mc_sc;
            best_v_dead = e_v_dead;
            best_exp = e_exp;
            best_win_pct = (((e_wins as f32) / (base_playout_seeds as f32)) * 100.0).round() as u8;
        }
    }

    // Stage 3B: Post-MC Emergency Joint 2-Unit VIP Rescue (runs ONLY when best plan still loses VIP on >=1 MC seed!)
    // Handles vacatable ally-tile retreat chains, {VIP retreat + Healer/ZOC/Kill}, and {2-ally Focus-Fire Kill on killer}.
    if best_v_dead > 0 && ctx.leader_slot != NONE {
        let vip_slot = ctx.leader_slot;
        if let Some(vip_pos_idx) = win_actions.iter().position(|a| a.slot == vip_slot) {
            let is_farm = win_style == PolicyStyle::SafeFarm && !escape_committed;
            let enemy_slots = get_alive_enemies(&root.sim);
            let tm = compute_threat_map(st, &root.sim, &enemy_slots);
            let plan_slots: Vec<u8> = win_actions.iter().map(|a| a.slot).collect();
            let goals: Vec<(usize, usize)> = if escape_committed && !inp.escape_coords.is_empty() {
                inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
            } else {
                enemy_slots.iter().map(|&es| (root.sim.units[es as usize].x as usize, root.sim.units[es as usize].y as usize)).collect()
            };
            let vip_escape_extra = if escape_committed && win_flank_esc && !goals.is_empty() {
                Some(build_escape_threat_cost(inp, &root.sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, ctx.total_team_hp_items == 0))
            } else {
                None
            };
            let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
            for &s in &plan_slots {
                let mt = root.sim.move_type_of(&root.sim.units[s as usize]);
                if goal_maps[mt].is_none() && !goals.is_empty() {
                    let mut m = distance_map_to(st, &goals, mt, false, vip_escape_extra.as_deref());
                    let u = &root.sim.units[s as usize];
                    if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                        m = distance_map_to(st, &goals, mt, true, vip_escape_extra.as_deref());
                    }
                    goal_maps[mt] = Some(m);
                }
            }
            let vmt = root.sim.move_type_of(&root.sim.units[vip_slot as usize]);
            let v_rec_map: Option<Vec<u16>> = if !ctx.all_rec_coords.is_empty() {
                let mut safe_rec: Vec<(usize, usize)> = ctx
                    .all_rec_coords
                    .iter()
                    .copied()
                    .filter(|&(x, y)| tm.cell_enemy_count[y * st.width + x] == 0)
                    .collect();
                if safe_rec.is_empty() {
                    safe_rec = ctx
                        .all_rec_coords
                        .iter()
                        .copied()
                        .filter(|&(x, y)| tm.cell_enemy_count[y * st.width + x] <= 1)
                        .collect();
                }
                if safe_rec.is_empty() {
                    None
                } else {
                    Some(distance_map_to(st, &safe_rec, vmt, false, None))
                }
            } else {
                None
            };
            let role_plan = build_squad_role_plan(
                inp,
                &root.sim,
                &ctx,
                &tm,
                if escape_committed { PolicyStyle::Escape } else { PolicyStyle::RegroupHeal },
                &plan_slots,
                &enemy_slots,
                goal_maps[vmt].as_deref(),
            );
            let escort_center = compute_vip_rear_anchor(st, &root.sim, &ctx, &tm, &plan_slots, &enemy_slots);
            let lu = &root.sim.units[vip_slot as usize];
            let lo = root.sim.officer_of(vip_slot);
            let vip_pos = Some((lu.x as usize, lu.y as usize));
            let vip_hp_ratio = (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32);
            let mut grid_buf = vec![NONE; st.width * st.height];

            // Identify up to 3 exact failing MC seeds for ultra-fast screening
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
                    verify_turns,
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

            // Build expanded VIP emergency candidates (RegroupHeal + Escape + vacatable ally tiles!)
            let mut vip_emerg: Vec<DirectAction> = Vec::with_capacity(20);
            let v_uctx = UnitGenCtx {
                goal_dist: goal_maps[vmt].as_deref(),
                rec_dist: v_rec_map.as_deref(),
                switch_dist: None,
                switch_target: None,
                escort_center,
                vip_pos,
                vip_hp_ratio,
                vip_front_dist: 0xffff,
                bait_slot: NONE,
                focus_slot: role_plan.vip_pursuers.first().copied().unwrap_or(NONE),
                vip_threateners: &role_plan.vip_pursuers,
                role_plan: &role_plan,
            };
            for &st_style in &[PolicyStyle::RegroupHeal, if escape_committed { PolicyStyle::Escape } else { PolicyStyle::Phalanx }] {
                for c in generate_unit_candidates(inp, &root.sim, &ctx, &tm, st_style, vip_slot, &v_uctx, &mut grid_buf, 10) {
                    if !vip_emerg.contains(&c.action) {
                        vip_emerg.push(c.action);
                    }
                }
            }
            // Add safest vacatable ally-occupied tiles reachable by VIP (vacate-chain retreat!)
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
                        let (dmg, _, atk_c) = estimate_cell_damage(st, &root.sim, &tm, vip_slot, x, y, NONE);
                        let tdef = terrain_defence(root.sim.terrain_idx(st, idx)) as f32;
                        let vsc = -(dmg as f32) - (atk_c as f32) * 600.0 + tdef * 12.0;
                        vacate_tiles.push((vsc, x, y, occ));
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

            // Pick top 6 most relevant helpers (closest to VIP, healers, or occupying vacatable tiles)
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
                let prio = d_vip - if occ_vac { 10 } else { 0 } - if is_hl { 3 } else { 0 };
                helpers.push((prio, s));
            }
            helpers.sort_by_key(|x| x.0);
            let top_helpers: Vec<u8> = helpers.into_iter().take(6).map(|x| x.1).collect();
            let killer_focus = role_plan.vip_pursuers.first().copied().unwrap_or(role_plan.focus_target);

            let mut helper_cands: Vec<(u8, Vec<DirectAction>)> = Vec::with_capacity(top_helpers.len());
            for &hs in &top_helpers {
                let hmt = root.sim.move_type_of(&root.sim.units[hs as usize]);
                let h_uctx = UnitGenCtx {
                    goal_dist: goal_maps[hmt].as_deref(),
                    rec_dist: None,
                    switch_dist: None,
                    switch_target: None,
                    escort_center,
                    vip_pos,
                    vip_hp_ratio,
                    vip_front_dist: 0xffff,
                    bait_slot: NONE,
                    focus_slot: killer_focus,
                    vip_threateners: &role_plan.vip_pursuers,
                    role_plan: &role_plan,
                };
                let mut acts: Vec<DirectAction> = Vec::with_capacity(8);
                for &hst in &[if escape_committed { PolicyStyle::Escape } else { PolicyStyle::Assault }, PolicyStyle::RegroupHeal] {
                    for c in generate_unit_candidates(inp, &root.sim, &ctx, &tm, hst, hs, &h_uctx, &mut grid_buf, 5) {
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
                // Fast screen on exact failing seeds first!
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
                        verify_turns,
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
                // Promising! Full 7-seed verification!
                let (mc_sc, v_dead, _, exp_g, wpct) = verify_multi_seed(
                    &root,
                    &ordered,
                    win_style,
                    inp,
                    &ctx,
                    escape_committed,
                    win_flank_esc,
                    is_farm,
                    boss_rush,
                    verify_turns,
                    &seeds_7,
                    sc_buf,
                    sims_run,
                );
                if v_dead < *best_v_dead || (v_dead == *best_v_dead && mc_sc > *best_final_sc + 500.0) {
                    *win_actions = ordered;
                    *best_v_dead = v_dead;
                    *best_final_sc = mc_sc;
                    *best_exp = exp_g;
                    *best_win_pct = wpct;
                    return v_dead == 0;
                }
                false
            };

            let mut rescued_zero = false;
            // Phase 3B-1: Single-unit VIP emergency retreats/heals
            for &vc in vip_emerg.iter().take(12) {
                if vc == win_actions[vip_pos_idx] {
                    continue;
                }
                let mut trial = win_actions.clone();
                trial[vip_pos_idx] = vc;
                if try_rescue_candidate(
                    &trial,
                    &mut win_actions,
                    &mut best_v_dead,
                    &mut best_final_sc,
                    &mut best_exp,
                    &mut best_win_pct,
                    &mut sc_buf,
                    &mut sims_run,
                ) {
                    rescued_zero = true;
                    break;
                }
            }
            // Phase 3B-2: 2-Unit Joint {VIP move/vacate + Helper heal/ZOC/kill/vacate}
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
                            if try_rescue_candidate(
                                &trial,
                                &mut win_actions,
                                &mut best_v_dead,
                                &mut best_final_sc,
                                &mut best_exp,
                                &mut best_win_pct,
                                &mut sc_buf,
                                &mut sims_run,
                            ) {
                                rescued_zero = true;
                                break 'joint_vh;
                            }
                        }
                    }
                }
            }
            // Phase 3B-3: 2-Ally Atomic Focus-Fire Kill on VIP's nearest pursuer!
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
                        if try_rescue_candidate(
                            &trial,
                            &mut win_actions,
                            &mut best_v_dead,
                            &mut best_final_sc,
                            &mut best_exp,
                            &mut best_win_pct,
                            &mut sc_buf,
                            &mut sims_run,
                        ) {
                            break 'joint_ff;
                        }
                    }
                }
            }
        }
    }

    let phase = match win_style {
        PolicyStyle::Escape => PhaseKind::Escape,
        PolicyStyle::SafeFarm => PhaseKind::Farm,
        PolicyStyle::BossStrike => PhaseKind::Finish,
        _ => PhaseKind::Combat,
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
