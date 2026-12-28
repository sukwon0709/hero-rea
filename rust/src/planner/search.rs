//! Method 2 + Phase 3 Rust Search Engine:
//!   Stage 0: Full-battle reinforcement-aware macro playout (< 0.5ms)
//!   Stage 1: Multi-turn real-engine lookahead over clean diverse styles
//!   Stage 2: TRUE Unit-Level Coordinate Ascent / Iterative Best-Response directly on MAIN.EXE!
//!   Stage 3: 7-to-11 Seed Closed-Loop Monte Carlo CVaR Verification + Phase 3 NNUE Leaf Value!

use crate::engine::ai::*;
use crate::engine::types::*;
use crate::planner::candidates::*;
use crate::planner::context::*;
use crate::planner::nnue;
use crate::planner::roles::*;
use crate::planner::sim::*;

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

/// Runs a fast unbranched full-battle macro playout (up to `max_turns` turns) including reinforcements!
fn run_macro_playout(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    mode: u8, // 0=COMBAT, 1=DEFENSE, 2=BOSS_RUSH, 3=ESCAPE, 4=FIGHT_ESCAPE
    max_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    sims_run: &mut u32,
) -> (bool, bool, bool, u8, u32, i32, i32) {
    let mut state = RolloutState::from_root(inp.sim.clone(), ctx);
    let mut spawned = [false; 64];
    let mut max_esc_prog = 0i32;

    for step in 0..max_turns {
        let sim_turn_1 = (inp.turn as usize) + 1 + step;
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(&inp.st, &mut state.sim, rein);
            }
        }
        let cur_ours = get_actable_ours(&inp.st, &state.sim).len();
        let cur_foes = get_alive_enemies(&state.sim).len();
        if cur_ours == 0 || cur_foes == 0 {
            break;
        }
        let (style, flank_esc) = match mode {
            3 => (PolicyStyle::Escape, true),
            5 => (PolicyStyle::Escape, false),
            4 => if step < 2 { (PolicyStyle::Phalanx, true) } else { (PolicyStyle::Escape, true) },
            2 => if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                (PolicyStyle::BossStrike, true)
            } else {
                (PolicyStyle::Assault, true)
            },
            1 => {
                if cur_foes >= cur_ours + 3 {
                    (PolicyStyle::BaitSafe, true)
                } else {
                    (PolicyStyle::Phalanx, true)
                }
            }
            _ => {
                let rem_left = (ctx.rem_turns - step as i32).max(1);
                if ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 2 || cur_foes <= 2) {
                    (PolicyStyle::BossStrike, true)
                } else if cur_foes > cur_ours + 2 {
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
        state = step_full_turn(&state, &plan, inp, ctx, sc_buf, seed.wrapping_add(((step + 1) as u32) * 733));
        *sims_run += 1;
        if state.escape_progress > max_esc_prog {
            max_esc_prog = state.escape_progress;
        }
        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }
    }

    (
        state.won_turn > 0 && state.vip_dead_turn == 0,
        state.won_by_early_exit,
        state.vip_dead_turn > 0,
        state.won_turn,
        state.dead_ally_mask.count_ones(),
        max_esc_prog,
        state.weighted_exp_gained as i32,
    )
}

use core::sync::atomic::{AtomicU32, Ordering};

/// Packed (map_id: u16 << 16 | last_turn: u16) for zero-unsafe sticky escape hysteresis.
static LAST_ESCAPE_LOCK: AtomicU32 = AtomicU32::new(0xffff_ffff);

/// Stage 0: Full-battle reinforcement-aware macro strategic directive.
fn decide_macro_directive(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    sc_buf: &mut AiScratch,
    sims_run: &mut u32,
) -> MacroDirective {
    if inp.preferred_victory == 1 && ctx.escape_reachable {
        return MacroDirective::Escape;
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
                    || (ctx.total_team_hp_items == 0 && projected >= our_cnt + 3))
            {
                LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
                return MacroDirective::Escape;
            }
        }
    }

    let has_rein = !inp.turn_reinforcements.is_empty();
    let has_boss_risk = ctx.boss_slot != NONE
        && !inp.rout_victory_only
        && (ctx.rem_turns <= ctx.finish_buffer + 9
            || ctx.pace_tight
            || (ctx.nearby_charging_enemies == 0 && ctx.pace_ratio >= 0.56))
        && (ctx.init_enemy_count <= 11 || ctx.pace_ratio >= 0.62);

    if !ctx.escape_reachable && !has_rein && !has_boss_risk {
        return MacroDirective::Combat;
    }

    let max_turns = (ctx.rem_turns as usize).clamp(2, 16);
    let seed = 54321u32.wrapping_add((inp.turn as u32) * 67);

    let (c_won, _, c_vip_dead, _, c_dead, _, _) =
        run_macro_playout(inp, ctx, 0, max_turns, seed, sc_buf, sims_run);

    let combat_hopeless = c_vip_dead || (!c_won && c_dead >= 3);
    let mut d_vip_dead = c_vip_dead;
    let mut d_hopeless = combat_hopeless;
    if combat_hopeless && ctx.escape_reachable {
        let (dw, _, dv, _, dd, _, _) =
            run_macro_playout(inp, ctx, 1, max_turns, seed.wrapping_add(19), sc_buf, sims_run);
        d_vip_dead = dv;
        d_hopeless = dv || (!dw && dd >= 3);
    }

    let zero_items = ctx.total_team_hp_items == 0;
    let outnumbered = projected >= (if inp.rout_victory_only { 12 } else { 18 }).max(((our_cnt * 11) + 4) / 5);
    let has_beans = ctx.total_team_hp_items >= 4;
    let all_combat_hopeless =
        ((c_vip_dead && d_vip_dead) && (!has_beans || outnumbered || (our_cnt <= 2 && ctx.init_enemy_count >= 5)))
            || (outnumbered && combat_hopeless && d_hopeless)
            || (zero_items && !c_won && combat_hopeless && d_hopeless && projected >= our_cnt + 3);

    if ctx.escape_reachable
        && (all_combat_hopeless
            || (inp.rout_victory_only && outnumbered && (!c_won || c_vip_dead)))
    {
        let esc_turns = ((ctx.escape_turns_needed as usize) + 6).max(max_turns).min(22);
        let (_, mut e_exit, mut e_vip_dead, _, mut e_dead, mut e_prog, mut e_exp) =
            run_macro_playout(inp, ctx, 3, esc_turns, seed, sc_buf, sims_run);
        let mut escape_viable = (!e_vip_dead && (e_exit || e_prog >= 1))
            || (outnumbered && (c_vip_dead || inp.rout_victory_only) && e_prog >= 2);
        if !escape_viable {
            let (_, d_exit, d_vdead, _, d_dead, d_prog, d_exp) =
                run_macro_playout(inp, ctx, 5, esc_turns, seed, sc_buf, sims_run);
            escape_viable = (!d_vdead && (d_exit || d_prog >= 1))
                || (outnumbered && (c_vip_dead || inp.rout_victory_only) && d_prog >= 2);
            if escape_viable {
                e_exit = d_exit;
                e_vip_dead = d_vdead;
                e_dead = d_dead;
                e_prog = d_prog;
                e_exp = d_exp;
            }
        }
        let _ = (e_exit, e_vip_dead, e_prog);
        if escape_viable {
            let next_rein = inp.turn_reinforcements.first().map_or(999i32, |r| r.turn as i32);
            if has_rein && next_rein - (inp.turn as i32) >= 3 && ctx.rem_turns >= ctx.escape_turns_needed + 6 {
                let (fe_won, _, fe_vip_dead, _, fe_dead, _, fe_exp) =
                    run_macro_playout(inp, ctx, 4, esc_turns, seed, sc_buf, sims_run);
                if fe_won && !fe_vip_dead && fe_dead <= e_dead && fe_exp >= e_exp + 60 {
                    return MacroDirective::Combat;
                }
            }
            LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
            return MacroDirective::Escape;
        }
    }

    if has_boss_risk && !c_won {
        let (b_won, _, b_vip_dead, _, b_dead, _, _) =
            run_macro_playout(inp, ctx, 2, max_turns, seed, sc_buf, sims_run);
        let max_b_dead = (our_cnt / 4).max(1) as u32;
        if b_won && !b_vip_dead && b_dead <= max_b_dead && !ctx.safe_farm_allowed {
            return MacroDirective::BossRush;
        }
    }

    MacroDirective::Combat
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

/// Stage 2 (THE METHOD 2 ENGINE): Unit-level Coordinate Ascent / Iterative Best Response directly
/// evaluated through the real `MAIN.EXE` turn simulator!
/// Tests each unit's top-K diverse legal candidates (respecting vacate-chains via `resolve_execution_order`),
/// evaluates VIP moves with 2-turn closed-loop lookahead (anti-corner-trap/encirclement), and keeps every proven gain!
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
    sims_run: &mut u32,
) -> (Vec<DirectAction>, f64) {
    let st = &inp.st;
    let enemy_slots = get_alive_enemies(&root.sim);
    let tm = compute_threat_map(st, &root.sim, &enemy_slots);

    // Precompute per-unit diverse candidates K=7 once from root state
    let goals: Vec<(usize, usize)> = if escape_committed && !inp.escape_coords.is_empty() {
        inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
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
            let mut m = distance_map_to(st, &goals, mt, false, vip_escape_extra.as_deref());
            let u = &root.sim.units[a.slot as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to(st, &goals, mt, true, vip_escape_extra.as_deref());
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
                    rec_maps[mt] = Some(distance_map_to(st, &safe_rec, mt, false, None));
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
            switch_dist_map = Some(distance_map_to(st, &[(swx, swy)], mt, false, None));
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

    // Multi-seed fast evaluation helper (depth=2 for VIP moves to catch 2-turn corner-traps/swarms, depth=1 for rest)
    let eval_plan_depth = |plan: &[DirectAction], depth: usize, sc_buf: &mut AiScratch, sims_run: &mut u32| -> f64 {
        let mut sum = 0.0f64;
        let mut worst = f64::INFINITY;
        for &sd in seeds {
            let sc = if depth <= 1 {
                let node = step_full_turn(root, plan, inp, ctx, sc_buf, sd);
                *sims_run += 1;
                eval_leaf(&node, inp, ctx, escape_committed, safe_farm_mode, boss_rush)
            } else {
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
            };
            sum += sc;
            if sc < worst {
                worst = sc;
            }
        }
        let mean = sum / (seeds.len() as f64);
        mean * 0.65 + worst * 0.35
    };

    let mut best_plan = init_plan.to_vec();
    let mut best_score = eval_plan_depth(&best_plan, 1, sc_buf, sims_run);
    let vip_ca_depth = if ctx.total_team_hp_items == 0 && ctx.rem_turns >= 3 && ctx.tracked_ours.len() <= 8 {
        3usize
    } else if ctx.rem_turns >= 2 {
        2usize
    } else {
        1usize
    };

    for _round in 0..rounds {
        let mut improved_any = false;
        for (slot, cands) in &unit_cands {
            let Some(pos) = best_plan.iter().position(|a| a.slot == *slot) else {
                continue;
            };
            let is_vip_slot = ctx.is_vip(*slot);
            let eval_d = if is_vip_slot { vip_ca_depth } else { 1 };
            let baseline = if eval_d > 1 {
                eval_plan_depth(&best_plan, eval_d, sc_buf, sims_run)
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
                let sc = eval_plan_depth(&ordered, eval_d, sc_buf, sims_run);
                if sc > local_best_sc + 180.0 {
                    local_best_sc = sc;
                    local_best_plan = Some(ordered);
                }
            }
            if let Some(p) = local_best_plan {
                best_plan = p;
                best_score = if eval_d > 1 {
                    eval_plan_depth(&best_plan, 1, sc_buf, sims_run)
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

    // Emergency 2-Unit Joint Rescue if VIP still dies on Turn 1 OR Turn 2 in best_plan!
    let mut rescue_score = if best_score < -5_000_000.0 {
        best_score
    } else if vip_ca_depth >= 2 {
        eval_plan_depth(&best_plan, 2, sc_buf, sims_run)
    } else {
        best_score
    };
    let rescue_d = if best_score < -5_000_000.0 { 1 } else { vip_ca_depth };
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
                            let sc = eval_plan_depth(&ordered, rescue_d, sc_buf, sims_run);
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

    // Stage 0: Full-battle reinforcement-aware macro playout
    let macro_dir = decide_macro_directive(inp, &ctx, &mut sc_buf, &mut sims_run);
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

    for i in 0..candidates.len().min(3) {
        let (style, flank_esc, ref plan, sc, _) = candidates[i];
        finalists.push((style, flank_esc, plan.clone(), sc));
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

    // Stage 3: 7-to-11 Seed Closed-Loop Monte Carlo CVaR Verification blended with 3-4 Turn Lookahead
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

    let mut best_idx = 0usize;
    let mut best_final_sc = f64::NEG_INFINITY;
    let mut best_v_dead = u32::MAX;
    let mut best_exp = 0i32;
    let mut best_win_pct = 50u8;

    for (idx, (style, flank_esc, plan, lookahead_sc)) in finalists.iter().enumerate() {
        let is_farm = *style == PolicyStyle::SafeFarm && !escape_committed;
        let (mut mc_sc, mut v_dead, min_vhp, mut exp_g, mut wpct) = verify_multi_seed(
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
            wpct = res11.4;
        }
        let blended = if v_dead > 0 {
            mc_sc
        } else {
            (*lookahead_sc) * 0.45 + mc_sc * 0.55
        };
        if blended > best_final_sc {
            best_final_sc = blended;
            best_idx = idx;
            best_v_dead = v_dead;
            best_exp = exp_g;
            best_win_pct = wpct;
        }
    }

    let (win_style, win_flank_esc, mut win_actions, _) = finalists.swap_remove(best_idx);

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
                        let tdef = terrain_defence(st.terrain[idx]) as f32;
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
