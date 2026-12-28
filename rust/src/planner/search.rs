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
    if node.won_turn == 0 && node.vip_dead_turn == 0 && nnue::IS_TRAINED {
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
        let style = match mode {
            3 => PolicyStyle::Escape,
            4 => if step < 2 { PolicyStyle::Phalanx } else { PolicyStyle::Escape },
            2 => if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
                PolicyStyle::BossStrike
            } else {
                PolicyStyle::Assault
            },
            1 => {
                if cur_foes >= cur_ours + 3 {
                    PolicyStyle::BaitSafe
                } else {
                    PolicyStyle::Phalanx
                }
            }
            _ => {
                let rem_left = (ctx.rem_turns - step as i32).max(1);
                if ctx.boss_slot != NONE && !inp.rout_victory_only && (rem_left <= ctx.finish_buffer + 2 || cur_foes <= 2) {
                    PolicyStyle::BossStrike
                } else if cur_foes > cur_ours + 2 {
                    PolicyStyle::Phalanx
                } else {
                    PolicyStyle::Assault
                }
            }
        };
        let plan = generate_seed_plan(inp, &state.sim, ctx, style, sc_buf);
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
                && projected >= (our_cnt * 2).max(12)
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

    let outnumbered = projected >= (if inp.rout_victory_only { 12 } else { 18 }).max(((our_cnt * 11) + 4) / 5);
    let has_beans = ctx.total_team_hp_items >= 4;
    let all_combat_hopeless =
        ((c_vip_dead && d_vip_dead) && (!has_beans || outnumbered || (our_cnt <= 2 && ctx.init_enemy_count >= 5)))
            || (outnumbered && combat_hopeless && d_hopeless);

    if ctx.escape_reachable
        && (all_combat_hopeless
            || (inp.rout_victory_only && outnumbered && (!c_won || c_vip_dead)))
    {
        let esc_turns = ((ctx.escape_turns_needed as usize) + 6).max(max_turns).min(22);
        let (_, e_exit, e_vip_dead, _, e_dead, e_prog, e_exp) =
            run_macro_playout(inp, ctx, 3, esc_turns, seed, sc_buf, sims_run);
        let escape_viable = (!e_vip_dead && (e_exit || e_prog >= 1))
            || (outnumbered && (c_vip_dead || inp.rout_victory_only) && e_prog >= 2);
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
    safe_farm_mode: bool,
    boss_rush: bool,
    lookahead_turns: usize,
    seed: u32,
    sc_buf: &mut AiScratch,
    sims_run: &mut u32,
) -> (f64, RolloutState) {
    let mut node = step_full_turn(root, first_turn, inp, ctx, sc_buf, seed);
    *sims_run += 1;
    for d in 1..lookahead_turns {
        if node.won_turn > 0 || node.vip_dead_turn > 0 {
            break;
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
        let next_plan = generate_seed_plan(inp, &node.sim, ctx, next_style, sc_buf);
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
    let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    for a in init_plan {
        let mt = root.sim.move_type_of(&root.sim.units[a.slot as usize]);
        if goal_maps[mt].is_none() && !goals.is_empty() {
            let mut m = distance_map_to(st, &goals, mt, false, None);
            let u = &root.sim.units[a.slot as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to(st, &goals, mt, true, None);
            }
            goal_maps[mt] = Some(m);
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
    let escort_center = compute_vip_rear_anchor(st, &root.sim, ctx, &tm, &plan_slots, &enemy_slots);
    let mut vip_threat_pairs: Vec<(usize, u8)> = Vec::new();
    let mut vip_pos = None;
    let mut vip_hp_ratio = 1.0f32;
    if ctx.leader_slot != NONE && root.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &root.sim.units[ctx.leader_slot as usize];
        let lo = root.sim.officer_of(ctx.leader_slot);
        vip_pos = Some((lu.x as usize, lu.y as usize));
        vip_hp_ratio = (lo.hp as f32) / (crate::engine::rules::max_hp(lo).max(1) as f32);
        for &es in &enemy_slots {
            let eu = &root.sim.units[es as usize];
            let d = manhattan(eu.x as usize, eu.y as usize, lu.x as usize, lu.y as usize);
            if (eu.flags & unit_flag::CONFUSED) == 0 && d <= 6 {
                vip_threat_pairs.push((d, es));
            }
        }
    }
    vip_threat_pairs.sort_by_key(|x| x.0);
    let vip_threateners: Vec<u8> = vip_threat_pairs.into_iter().map(|x| x.1).collect();
    let focus_slot = pick_focus_target(&root.sim, ctx, &plan_slots, &vip_threateners, style);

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
            rec_dist: None,
            switch_dist: if a.slot == switch_slot { switch_dist_map.as_deref() } else { None },
            switch_target: if a.slot == switch_slot { active_switch } else { None },
            escort_center,
            vip_pos,
            vip_hp_ratio,
            vip_front_dist,
            bait_slot: NONE,
            focus_slot,
            vip_threateners: &vip_threateners,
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
    let vip_ca_depth = if ctx.rem_turns >= 2 { 2usize } else { 1usize };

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
                        for &h_cand in h_cands.iter().take(4) {
                            if h_cand.kind == DirectKind::Wait {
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
    let mut candidates: Vec<(PolicyStyle, Vec<DirectAction>, f64, RolloutState)> = Vec::new();
    for &style in &styles {
        let plan = generate_seed_plan(inp, &inp.sim, &ctx, style, &mut sc_buf);
        if plan.is_empty() {
            continue;
        }
        if candidates.iter().any(|(_, p, _, _)| p == &plan) {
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
        candidates.push((style, plan, cvar_sc, rep_leaf));
    }

    let all_combat_kills_vip = !candidates.is_empty() && candidates.iter().all(|(_, _, _, l)| l.vip_dead_turn > 0);
    let any_combat_wins = candidates.iter().any(|(_, _, _, l)| l.won_turn > 0 && l.vip_dead_turn == 0);
    let mut escape_committed = ctx.escape_reachable
        && (inp.preferred_victory == 1
            || (macro_dir == MacroDirective::Escape && !any_combat_wins)
            || all_combat_kills_vip
            || (ctx.tracked_ours.len() == 1 && !any_combat_wins));

    if escape_committed && !inp.escape_coords.is_empty() {
        let esc_plan = generate_seed_plan(inp, &inp.sim, &ctx, PolicyStyle::Escape, &mut sc_buf);
        let mut esc_cands: Vec<(PolicyStyle, Vec<DirectAction>, f64, RolloutState)> = Vec::new();
        if !esc_plan.is_empty() {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &esc_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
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
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, esc_plan, cvar_sc, rep));
        }
        let rh_plan = generate_seed_plan(inp, &inp.sim, &ctx, PolicyStyle::RegroupHeal, &mut sc_buf);
        if !rh_plan.is_empty() && !esc_cands.iter().any(|(_, p, _, _)| p == &rh_plan) {
            let (sc1, leaf1) = eval_plan_lookahead(
                &root,
                &rh_plan,
                PolicyStyle::Escape,
                inp,
                &ctx,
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
                false,
                false,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let cvar_sc = ((sc1 + sc2) * 0.5) * 0.65 + sc1.min(sc2) * 0.35;
            let rep = if leaf2.vip_dead_turn > 0 && leaf1.vip_dead_turn == 0 { leaf2 } else { leaf1 };
            esc_cands.push((PolicyStyle::Escape, rh_plan, cvar_sc, rep));
        }
        let all_esc_kill_vip = esc_cands.is_empty() || esc_cands.iter().all(|(_, _, _, l)| l.vip_dead_turn > 0);
        if all_esc_kill_vip && !all_combat_kills_vip && inp.preferred_victory != 1 {
            // Never commit suicide into an escape ambush when combat keeps VIP alive!
            escape_committed = false;
            LAST_ESCAPE_LOCK.store(0xffff_ffff, Ordering::Relaxed);
        } else if !esc_cands.is_empty() {
            LAST_ESCAPE_LOCK.store(((inp.map_id as u32) << 16) | (inp.turn as u32), Ordering::Relaxed);
            candidates = esc_cands;
        }
    }

    candidates.sort_by(|a, b| b.2.total_cmp(&a.2));

    // Stage 2: TRUE Unit-Level Coordinate Ascent + 2-Unit Emergency Rescue on top 2 plans!
    let ca_seeds = [base_seed, second_seed];
    let ca_rounds = if ctx.tracked_ours.len() <= 8 { 2 } else { 1 };
    let mut finalists: Vec<(PolicyStyle, Vec<DirectAction>, f64)> = Vec::new();

    for i in 0..candidates.len().min(3) {
        let (style, ref plan, sc, _) = candidates[i];
        finalists.push((style, plan.clone(), sc));
    }
    for i in 0..candidates.len().min(2) {
        let (style, ref plan, _, _) = candidates[i];
        let is_farm = style == PolicyStyle::SafeFarm && !escape_committed;
        let (improved, _) = run_coordinate_ascent(
            &root,
            plan,
            style,
            inp,
            &ctx,
            escape_committed,
            is_farm,
            boss_rush,
            &ca_seeds,
            ca_rounds,
            &mut sc_buf,
            &mut sims_run,
        );
        if !finalists.iter().any(|(_, p, _)| p == &improved) {
            let (l1, _) = eval_plan_lookahead(
                &root,
                &improved,
                style,
                inp,
                &ctx,
                escape_committed,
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
                is_farm,
                boss_rush,
                lookahead_turns,
                second_seed,
                &mut sc_buf,
                &mut sims_run,
            );
            let l_sc = ((l1 + l2) * 0.5) * 0.65 + l1.min(l2) * 0.35;
            finalists.push((style, improved, l_sc));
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
    let verify_turns = 2usize.min(lookahead_turns);

    let mut best_idx = 0usize;
    let mut best_final_sc = f64::NEG_INFINITY;
    let mut best_exp = 0i32;
    let mut best_win_pct = 50u8;

    for (idx, (style, plan, lookahead_sc)) in finalists.iter().enumerate() {
        let is_farm = *style == PolicyStyle::SafeFarm && !escape_committed;
        let (mut mc_sc, mut v_dead, min_vhp, mut exp_g, mut wpct) = verify_multi_seed(
            &root,
            plan,
            *style,
            inp,
            &ctx,
            escape_committed,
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
            best_exp = exp_g;
            best_win_pct = wpct;
        }
    }

    let (win_style, win_actions, _) = finalists.swap_remove(best_idx);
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
