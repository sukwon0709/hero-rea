//! Compact, clean per-unit legal action generator & seed team-plan builder.
//! Separates per-category diversity selection (`cat_score`) from apples-to-apples style ranking (`score`)
//! so seed plans cleanly execute each style while Coordinate Ascent explores every diverse category directly on MAIN.EXE.

use crate::engine::ai::{execute_direct_unit, AiScratch};
use crate::engine::combat::{heal_useful, healing_item_spec, unit_leaves};
use crate::engine::hex::*;
use crate::engine::rules::*;
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::roles::*;

#[derive(Clone, Copy, Debug)]
pub struct ScoredAction {
    pub action: DirectAction,
    pub score: f32,
    pub cat_score: f32,
    pub expected_exp: i32,
    pub kills: bool,
    pub category: u8, // 0=special/obj, 1=kill, 2=attack/chip, 3=tactic, 4=heal/item, 5=advance, 6=safe_move, 7=stay
}

/// Computes reachable empty (or own) tiles for `slot` via exact MAIN.EXE `flood_move`.
pub fn reachable_tiles(st: &StaticData, sim: &SimState, slot: u8, grid: &mut [u8]) -> Vec<(usize, usize)> {
    let u = &sim.units[slot as usize];
    if u.status != status::FIELD {
        return Vec::new();
    }
    let mp = if (u.flags & unit_flag::SCRIPTED) != 0 {
        100
    } else {
        move_points(sim.officer_of(slot), &st.items)
    };
    flood_move(
        st,
        sim,
        slot,
        (u.x as usize, u.y as usize),
        grid,
        0,
        mp,
        None,
        None,
        None,
        |_, _| {},
    );
    let mut out = Vec::with_capacity(48);
    let w = st.width;
    let h = st.height;
    let sx = u.x as usize;
    let sy = u.y as usize;
    let max_r = mp as usize;
    let min_y = sy.saturating_sub(max_r);
    let max_y = (sy + max_r).min(h - 1);
    let min_x = sx.saturating_sub(max_r);
    let max_x = (sx + max_r).min(w - 1);
    for y in min_y..=max_y {
        let row = y * w;
        for x in min_x..=max_x {
            let idx = row + x;
            if grid[idx] != NONE {
                let occ = sim.unit_at[idx];
                if occ == NONE || occ == slot {
                    out.push((x, y));
                }
            }
        }
    }
    out
}

pub struct UnitGenCtx<'a> {
    pub goal_dist: Option<&'a [u16]>,
    pub rec_dist: Option<&'a [u16]>,
    pub switch_dist: Option<&'a [u16]>,
    pub switch_target: Option<(usize, usize)>,
    pub switch_is_victory: bool,
    pub special_runner_mask: u16,
    pub direct_sprint: bool,
    pub spare_sandbag: bool,
    pub support_safe: bool,
    pub specialist_mode: u8, // 0=default, 1=BossRushDirect, 2=SiegePush, 3=SafeKite, 4=FunnelCarry
    pub sb_backup_confuse_mask: u32,
    pub escort_center: Option<(usize, usize)>,
    pub vip_pos: Option<(usize, usize)>,
    pub vip_hp_ratio: f32,
    pub vip_front_dist: u16,
    pub bait_slot: u8,
    pub focus_slot: u8,
    pub vip_threateners: &'a [u8],
    pub role_plan: &'a SquadRolePlan,
    pub sim_turn_offset: u16,
}

/// Computes diverse top-K legal candidate actions for `slot` under `style`.
pub fn generate_unit_candidates(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    tm: &ThreatMap,
    style: PolicyStyle,
    slot: u8,
    uctx: &UnitGenCtx<'_>,
    grid_buf: &mut [u8],
    max_k: usize,
) -> Vec<ScoredAction> {
    let st = &inp.st;
    let u = &sim.units[slot as usize];
    if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED | unit_flag::SCRIPTED)) != 0 {
        return Vec::new();
    }
    let o = sim.officer_of(slot);
    let mh = max_hp(o).max(1) as i32;
    let hp_ratio = (o.hp as f32) / (mh as f32);
    let vip = ctx.is_vip(slot);
    let unit_role = uctx.role_plan.role_of(slot);
    let is_breacher = unit_role == UnitRole::Breacher;
    let is_role_support = unit_role == UnitRole::Support;
    let is_band = o.cls == CLASS_BAND;
    let is_supply = o.cls == CLASS_SUPPLY;
    let is_support = is_band || is_supply || o.cls == CLASS_SORCERER;
    let zero_items = ctx.total_team_hp_items == 0;
    let can_exit = ctx.can_trigger_exit(inp, slot);
    let vip_needs_lv = vip && ((o.level as f32) < uctx.role_plan.squad_avg_level + 1.5 || o.level < 35);
    let is_escape = style == PolicyStyle::Escape;
    let dedicated_nonvip_exiter = is_escape && can_exit && !vip && !inp.any_ally_exit;
    let vip_is_nonexiter = is_escape
        && !inp.any_ally_exit
        && ctx.leader_slot != NONE
        && !ctx.can_trigger_exit(inp, ctx.leader_slot);
    let is_farm = style == PolicyStyle::SafeFarm;
    let is_boss_direct = uctx.specialist_mode == 1;
    let is_siege_push = uctx.specialist_mode == 2;
    let is_safe_kite = uctx.specialist_mode == 3;
    let is_funnel_carry = uctx.specialist_mode == 4;
    let is_boss_corridor = uctx.specialist_mode == 5;
    let is_esc_rearguard = uctx.specialist_mode == 6;
    let is_fortress_hold = uctx.specialist_mode == 7;
    let is_tactic_burn = uctx.specialist_mode == 8;
    let mut max_field_lv = o.level;
    for &os in &ctx.tracked_ours {
        if sim.units[os as usize].status == status::FIELD {
            let ol = sim.officer_of(os).level;
            if ol > max_field_lv {
                max_field_lv = ol;
            }
        }
    }
    let live_foe_cnt = (PLAYER_SLOTS..UNIT_SLOTS)
        .filter(|&es| sim.units[es].status == status::FIELD)
        .count();
    let safe_closeout_funnel = !is_escape
        && style != PolicyStyle::RegroupHeal
        && style != PolicyStyle::SurviveHold
        && !ctx.pace_tight
        && (is_funnel_carry || live_foe_cnt <= 5);
    let climber_key = |os: u8, oo: &crate::engine::types::Officer| -> u64 {
        let lv = oo.level as u64;
        if uctx.role_plan.squad_avg_level < 16.0 && oo.level < 22 {
            // Early hyper-carry snowball: respect exp_weights first, then level & combat stats
            let ew = ((inp.exp_weights[os as usize].max(0.0) * 100.0) as u64).min(1000);
            let stat = (oo.force as u64) + (oo.lead as u64);
            let base_k = ew * 10_000 + lv * 200 + stat + (oo.exp as u64);
            let oid_tie = (0xffffu16.saturating_sub(sim.units[os as usize].officer)) as u64;
            return (base_k << 16) | oid_tie;
        }
        let ew = inp.exp_weights[os as usize];
        let ew_tier: u64 = if ew >= 2.2 { 2 } else if ew >= 1.1 { 1 } else { 0 };
        let has_4mp = oo.level >= 24 && matches!(oo.cls, 1 | 2 | 4 | 5 | 6 | 7 | 8 | 12 | 15);
        let base_k = ew_tier * 50_000_000 + lv * lv * lv * 10 + lv * 100 + (oo.exp as u64) + if has_4mp { 18_000 } else { 0 };
        let oid_tie = (0xffffu16.saturating_sub(sim.units[os as usize].officer)) as u64;
        (base_k << 16) | oid_tie
    };
    let early_funnel_eligible = uctx.role_plan.squad_avg_level < 16.0
        || (uctx.role_plan.squad_avg_level >= 9.5 && o.level >= 18);
    let lv99_rank: u8 = if !vip
        && (is_farm || safe_closeout_funnel)
        && o.level < 99
        && !(o.intel == 94 && o.level >= 98)
        && early_funnel_eligible
    {
        let my_key = climber_key(slot, o);
        let mut higher = 0u8;
        for &os in &ctx.tracked_ours {
            if os != slot && !ctx.is_vip(os) && sim.units[os as usize].status == status::FIELD {
                let oo = sim.officer_of(os);
                if oo.level < 99
                    && !(oo.intel == 94 && oo.level >= 98)
                    && climber_key(os, oo) > my_key
                {
                    higher += 1;
                }
            }
        }
        higher
    } else {
        9
    };
    let mut rank0_unacted_carry: Option<(u8, usize, usize, usize)> = None;
    let mut rank0_unacted_support: Option<(u8, usize, usize, usize)> = None;
    let allow_yield_to_carry = (is_funnel_carry || is_farm || safe_closeout_funnel || uctx.role_plan.squad_avg_level < 16.0)
        && (lv99_rank >= 1 || (vip && uctx.role_plan.squad_avg_level < 16.0));
    if allow_yield_to_carry {
        let mut best_key = 0u64;
        for &os in &ctx.tracked_ours {
            if os == slot || ctx.is_vip(os) || sim.units[os as usize].status != status::FIELD {
                continue;
            }
            if vip && inp.exp_weights[os as usize] <= inp.exp_weights[slot as usize] * 1.15 {
                continue;
            }
            let ou = &sim.units[os as usize];
            if (ou.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
                continue;
            }
            let oo = sim.officer_of(os);
            let carry_lv_ok = oo.level >= 18 || (uctx.role_plan.squad_avg_level < 16.0 && inp.exp_weights[os as usize] >= 2.5);
            if oo.level >= 99 || !carry_lv_ok || (oo.intel == 94 && oo.level >= 98) {
                continue;
            }
            let key = climber_key(os, oo);
            if key > best_key {
                let omh = max_hp(oo).max(1) as f32;
                let omp = move_points(oo, &st.items) as usize;
                if (oo.hp as f32) >= omh * 0.60 && CLASS_RANGE[oo.cls as usize] != NONE {
                    best_key = key;
                    let r_max = omp + if CLASS_RANGE[oo.cls as usize] >= 1 { 2 } else { 1 };
                    rank0_unacted_carry = Some((os, ou.x as usize, ou.y as usize, r_max));
                    if ou.mp >= 4 && oo.level >= 24 {
                        rank0_unacted_support = Some((os, ou.x as usize, ou.y as usize, omp + 2));
                    } else {
                        rank0_unacted_support = None;
                    }
                }
            }
        }
    }
    let mut vip_unacted_kill: Option<(usize, usize, usize)> = None;
    let mut vip_soften_pos: Option<(usize, usize, u8)> = None;
    if !vip
        && !is_escape
        && !ctx.pace_tight
        && ctx.leader_slot != NONE
        && ctx.rem_turns > ctx.finish_buffer + 6
    {
        let vu = &sim.units[ctx.leader_slot as usize];
        if vu.status == status::FIELD && (vu.flags & unit_flag::CONFUSED) == 0 {
            let vo = sim.officer_of(ctx.leader_slot);
            let vmh = max_hp(vo).max(1) as f32;
            let vhp_r = (vo.hp as f32) / vmh;
            if vo.level < 15 && vhp_r >= 0.68 {
                vip_soften_pos = Some((vu.x as usize, vu.y as usize, vo.level));
            }
            let min_vhp = if vo.level < 15 { 0.70 } else { 0.78 };
            if (vu.flags & unit_flag::ACTED) == 0 && vo.level < 20 && vhp_r >= min_vhp {
                let vmp = move_points(vo, &st.items) as usize;
                let r_max = vmp + if vo.level >= 6 && vu.mp >= 4 { 2 } else { 1 };
                vip_unacted_kill = Some((vu.x as usize, vu.y as usize, r_max));
            }
        }
    }
    let is_cohort_climber = o.level < 99
        && !(o.intel == 94 && o.level >= 98)
        && (vip || inp.exp_weights[slot as usize] >= 2.2);
    let farm_funnel_mult = if is_farm && o.level < 99 && !(o.intel == 94 && o.level >= 98) {
        if (is_band || is_supply) && o.level < 24 {
            3.20
        } else if (is_band || is_supply) && (is_cohort_climber || o.level < max_field_lv) {
            if is_cohort_climber { 3.80 } else { 1.40 }
        } else if o.cls == CLASS_SORCERER && (is_cohort_climber || o.level < max_field_lv) {
            if is_cohort_climber { 3.40 } else { 1.40 }
        } else if vip {
            3.60
        } else {
            match lv99_rank {
                0 => if o.level >= 35 { 6.20 } else { 4.20 },
                1 => 2.80,
                2 => 1.50,
                _ => 0.30,
            }
        }
    } else if is_funnel_carry && o.level < 99 && !(o.intel == 94 && o.level >= 98) {
        if vip || is_cohort_climber {
            match lv99_rank {
                0 => 3.40,
                1 => 2.10,
                _ => 1.75,
            }
        } else {
            match lv99_rank {
                0 => 2.60,
                1 => 1.35,
                _ => 0.55,
            }
        }
    } else if !is_escape && o.level < 99 && !(o.intel == 94 && o.level >= 98) {
        if is_cohort_climber {
            match lv99_rank {
                0 => 1.55,
                1 => 1.35,
                _ => 1.25,
            }
        } else if inp.exp_weights[slot as usize] < 0.75 && o.level >= 18 {
            0.60
        } else {
            1.0
        }
    } else {
        1.0
    };
    let w_exp = if is_escape {
        inp.exp_weights[slot as usize].clamp(1.0, 2.8)
    } else {
        inp.exp_weights[slot as usize] * (if vip_needs_lv { 1.45 } else { 1.0 }) * farm_funnel_mult
    };
    let atk_range = CLASS_RANGE[o.cls as usize];
    let atk = attack_power(o, u.morale, &st.items);
    let is_boss_strike = style == PolicyStyle::BossStrike;
    let is_bait = style == PolicyStyle::BaitSafe;
    let is_regroup = style == PolicyStyle::RegroupHeal;
    let is_choke = style == PolicyStyle::ChokeHold;
    let is_regroup_vip = style == PolicyStyle::RegroupVip;
    let is_special_win = style == PolicyStyle::SpecialWin;
    let is_survive_hold = style == PolicyStyle::SurviveHold;
    let is_baiter = is_bait && slot == uctx.bait_slot;
    let is_special_runner = is_special_win && (slot as usize) < PLAYER_SLOTS && ((uctx.special_runner_mask >> slot) & 1) != 0;
    let guarded_vsw_any = is_special_win
        && ctx.has_victory_switches
        && inp.treasures.iter().any(|tr| {
            tr.is_victory_switch
                && (PLAYER_SLOTS..UNIT_SLOTS).any(|es| {
                    let eu = &sim.units[es];
                    eu.status == status::FIELD && manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize) <= 2
                })
        });
    let is_nonvip_special_runner = is_special_runner && !vip && (!uctx.switch_is_victory || guarded_vsw_any);
    let is_special_vip_hold = is_special_win && vip && !is_special_runner;
    let my_mp_u16 = move_points(o, &st.items) as u16;
    let vip_mp = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        move_points(sim.officer_of(ctx.leader_slot), &st.items) as u16
    } else {
        4
    };

    let tiles = reachable_tiles(st, sim, slot, grid_buf);
    if tiles.is_empty() {
        return Vec::new();
    }

    let oid = u.officer as usize;
    let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
    let my_mt = sim.move_type_of(u);
    let my_dist = uctx.goal_dist.map_or(0xffff, |gd| gd[u.y as usize * st.width + u.x as usize]);
    let my_rec_dist = uctx.rec_dist.map_or(0xffff, |rd| rd[u.y as usize * st.width + u.x as usize]);
    let my_sw_dist = uctx.switch_dist.map_or(0xffff, |sd| sd[u.y as usize * st.width + u.x as usize]);
    let my_breach_dist = if is_breacher {
        uctx.role_plan.breach_edge_dist.as_deref().map_or(0xffff, |bd| bd[u.y as usize * st.width + u.x as usize])
    } else {
        0xffff
    };

    let mut castable = [0u8; TACTIC_COUNT];
    let castable_len = castable_tactics_into(o, u.mp, &st.learn, &mut castable);

    let mut heal_items: Vec<(u8, u8)> = Vec::new();
    let mut book_items: Vec<(u8, u8)> = Vec::new();
    for (idx, &id) in o.items.iter().enumerate() {
        if id == NONE {
            continue;
        }
        if healing_item_spec(id).is_some() {
            heal_items.push((idx as u8, id));
        } else if (0x22..=0x2a).contains(&id) {
            book_items.push((idx as u8, id));
        }
    }
    let has_hp_heal_cap = !heal_items.is_empty() || castable[..castable_len].iter().any(|&t| t >= 24);

    let my_duels: Vec<&DuelInfo> = inp
        .duels
        .iter()
        .filter(|d| d.ally_slot == slot && sim.units[d.enemy_slot as usize].status == status::FIELD)
        .collect();
    let has_active_defect = my_duels.iter().any(|d| d.is_defect);
    let has_active_special_duel = is_special_runner && my_duels.iter().any(|d| d.ends_battle || d.is_map_unlock || d.is_defect);
    let vip_solo_combatant = vip
        && !ctx.tracked_ours.iter().any(|&os| {
            os != slot
                && sim.units[os as usize].status == status::FIELD
                && !matches!(sim.officer_of(os).cls, CLASS_BAND | CLASS_SUPPLY)
        });

    let my_treasure = inp.treasures.iter().find(|tr| {
        !tr.is_switch
            && (tr.who_officer == NONE_U16 || tr.who_officer == my_id)
            && manhattan(u.x as usize, u.y as usize, tr.x as usize, tr.y as usize) <= 7
    });

    let alive_enemies = get_alive_enemies(sim);
    let zero_enemy_ambush = alive_enemies.is_empty() && ctx.has_area_ambushes;
    let matches_zero_ambush = zero_enemy_ambush
        && inp.ambushes.iter().any(|az| az.x1 != 255 && (az.officer == NONE_U16 || az.officer == my_id));

    // Closest enemy to VIP for escort ZOC-intercept screening in ESCAPE mode
    let mut vip_nearest_pursuer: Option<(usize, usize)> = None;
    if is_escape && !vip && !dedicated_nonvip_exiter {
        if let Some((vx, vy)) = uctx.vip_pos {
            let mut best_d = 9usize;
            for &es in &alive_enemies {
                let eu = &sim.units[es as usize];
                if (eu.flags & unit_flag::CONFUSED) != 0 || eu.mode == ai_mode::HOLD {
                    continue;
                }
                let d = manhattan(vx, vy, eu.x as usize, eu.y as usize);
                if d < best_d {
                    best_d = d;
                    vip_nearest_pursuer = Some((eu.x as usize, eu.y as usize));
                }
            }
        }
    }

    let mut best_by_cat: [Option<ScoredAction>; 8] = [None; 8];
    let mut second_attack: Option<ScoredAction> = None;
    let mut second_tactic: Option<ScoredAction> = None;
    let mut best_vip_heal: Option<ScoredAction> = None;
    // 4 directional escape/reposition quadrants for VIP (N, E, S, W relative to current pos)
    let mut vip_quad_safe: [Option<ScoredAction>; 4] = [None; 4];

    let ux0 = u.x as isize;
    let uy0 = u.y as isize;

    let mut offer = |cand: ScoredAction| {
        let c = cand.category as usize;
        if c == 4 && cand.action.target != NONE && ctx.is_vip(cand.action.target) {
            if best_vip_heal.map_or(true, |prev| cand.cat_score > prev.cat_score) {
                best_vip_heal = Some(cand);
            }
        }
        if vip && (c == 5 || c == 6) {
            let dx = cand.action.dest_x as isize - ux0;
            let dy = cand.action.dest_y as isize - uy0;
            if dx != 0 || dy != 0 {
                let q = if dx.abs() >= dy.abs() {
                    if dx > 0 { 1 } else { 3 }
                } else if dy < 0 {
                    0
                } else {
                    2
                };
                if vip_quad_safe[q].map_or(true, |prev| cand.cat_score > prev.cat_score) {
                    vip_quad_safe[q] = Some(cand);
                }
            }
        }
        if let Some(prev) = best_by_cat[c] {
            if cand.cat_score > prev.cat_score {
                if c == 1 || c == 2 {
                    if second_attack.map_or(true, |s| prev.cat_score > s.cat_score) {
                        second_attack = Some(prev);
                    }
                } else if c == 3 {
                    if second_tactic.map_or(true, |s| prev.cat_score > s.cat_score) {
                        second_tactic = Some(prev);
                    }
                }
                best_by_cat[c] = Some(cand);
            } else if (c == 1 || c == 2) && cand.action.target != prev.action.target {
                if second_attack.map_or(true, |s| cand.cat_score > s.cat_score) {
                    second_attack = Some(cand);
                }
            } else if c == 3 && (cand.action.id != prev.action.id || cand.action.target != prev.action.target) {
                if second_tactic.map_or(true, |s| cand.cat_score > s.cat_score) {
                    second_tactic = Some(cand);
                }
            }
        } else {
            best_by_cat[c] = Some(cand);
        }
    };

    let nonvip_near_special = is_nonvip_special_runner
        && (uctx.direct_sprint || my_dist <= my_mp_u16.saturating_mul(2).saturating_add(2));
    let threat_w = if nonvip_near_special {
        0.06
    } else if is_nonvip_special_runner {
        0.30
    } else if is_special_vip_hold {
        0.92
    } else {
        match style {
            PolicyStyle::Phalanx => 0.42,
            PolicyStyle::Assault => 0.14,
            PolicyStyle::BaitSafe => 0.55,
            PolicyStyle::BossStrike => 0.08,
            PolicyStyle::SafeFarm => 0.45,
            PolicyStyle::Escape => 0.28,
            PolicyStyle::RegroupHeal => 1.15,
            PolicyStyle::ChokeHold => 0.72,
            PolicyStyle::RegroupVip => 0.65,
            PolicyStyle::SpecialWin => {
                if !vip && ctx.has_victory_switches && uctx.direct_sprint { 0.20 } else { 0.45 }
            }
            PolicyStyle::SurviveHold => 0.92,
        }
    };

    // Band `+` cross aura bonus helper (adjacent to ANY ally needing MP / Band units — includes Lord & combat casters!)
    let my_max_mp = max_mp(o).min(255) as u8;
    let my_needs_mp = my_max_mp >= 8 && u.mp < my_max_mp;
    let my_mp_starved = my_max_mp >= 12 && u.mp < 16;
    let sb_pos = if ctx.sandbag_slot != NONE && sim.units[ctx.sandbag_slot as usize].status == status::FIELD {
        let su = &sim.units[ctx.sandbag_slot as usize];
        Some((su.x as usize, su.y as usize))
    } else {
        None
    };
    let nearest_band_pos = if is_farm && my_max_mp >= 8 && (!is_band || u.mp < 20) {
        let mut best: Option<(usize, usize)> = None;
        let mut bd = 999usize;
        for &os in &ctx.tracked_ours {
            if os == slot || sim.units[os as usize].status != status::FIELD {
                continue;
            }
            if sim.officer_of(os).cls == CLASS_BAND {
                let bu = &sim.units[os as usize];
                let d = manhattan(u.x as usize, u.y as usize, bu.x as usize, bu.y as usize);
                if d < bd {
                    bd = d;
                    best = Some((bu.x as usize, bu.y as usize));
                }
            }
        }
        best
    } else {
        None
    };
    let adj_other_band = |tx: usize, ty: usize| -> bool {
        for dir in 0..4usize {
            let Some((nx, ny)) = neighbour(st, tx, ty, dir) else {
                continue;
            };
            let ns = sim.unit_at(st, nx, ny);
            if ns != NONE && ns != slot && side_of(ns) && sim.officer_of(ns).cls == CLASS_BAND {
                return true;
            }
        }
        false
    };
    let band_cross_bonus = |tx: usize, ty: usize| -> f32 {
        if is_escape
            || (is_boss_direct && my_dist > 6)
            || (is_siege_push && my_dist > 7)
            || (is_boss_strike && ctx.pace_tight && !my_mp_starved)
        {
            return 0.0;
        }
        let mut bonus = 0.0f32;
        let mut open_cross = 0u8;
        let non_sb_cnt_pre = alive_enemies
            .iter()
            .filter(|&&es| es != ctx.sandbag_slot && !(!inp.rout_victory_only && es == ctx.boss_slot))
            .count();
        let farm_hub_active = is_farm && (alive_enemies.len() <= 2 || non_sb_cnt_pre == 0);
        // During normal CLEAR_THREATS (non-farm), only grant marching Band cohesion when NOT retreating backward away from the frontline!
        let nd_fwd = uctx.goal_dist.map_or(my_dist, |gd| gd[ty * st.width + tx]);
        let fwd_march_ok = is_farm || nd_fwd <= my_dist || my_dist <= 8;
        for dir in 0..4usize {
            let Some((nx, ny)) = neighbour(st, tx, ty, dir) else {
                continue;
            };
            if is_band && is_farm && move_cost(0, sim.terrain_at(st, nx, ny)) < 100 {
                let nocc = sim.unit_at(st, nx, ny);
                if nocc == NONE || side_of(nocc) {
                    open_cross += 1;
                }
            }
            let ns = sim.unit_at(st, nx, ny);
            if ns == NONE || ns == slot || !side_of(ns) {
                continue;
            }
            let no = sim.officer_of(ns);
            let nmax = max_mp(no).min(255) as u8;
            let nmp = sim.units[ns as usize].mp;
            let n_cohort = no.level < 99 && (ctx.is_vip(ns) || inp.exp_weights[ns as usize] >= 2.0);
            if is_band {
                if no.cls == CLASS_BAND {
                    if is_farm {
                        bonus += 1_650.0; // Perpetual Band-to-Band orthogonal MP battery!
                    } else if fwd_march_ok {
                        bonus += 290.0; // Keep Band #1 & #2 marching together in CLEAR_THREATS without camping behind the front!
                    }
                } else if is_farm && no.cls == CLASS_SUPPLY && nmp < 24 {
                    bonus += 1_150.0; // Keep Supply infinitely charged for #24/#33 heals!
                } else if nmax >= 12 && nmp < 16 {
                    bonus += if ctx.hold_boss_cleanup && !is_farm { 380.0 } else if is_farm { 720.0 } else if fwd_march_ok { 210.0 } else { 90.0 };
                } else if nmax >= 8 && (nmp < nmax || no.cls == CLASS_BAND || no.cls == CLASS_SUPPLY || no.cls == CLASS_SORCERER || is_farm) {
                    bonus += if is_farm { 520.0 } else if fwd_march_ok && n_cohort { 130.0 } else if fwd_march_ok { 70.0 } else { 0.0 };
                }
            } else if no.cls == CLASS_BAND {
                if is_farm && is_supply && u.mp < 24 {
                    bonus += 1_350.0;
                } else if my_mp_starved {
                    bonus += if ctx.hold_boss_cleanup && !is_farm { 360.0 } else if is_farm { 1_150.0 } else if fwd_march_ok { 200.0 } else { 80.0 };
                } else if my_needs_mp || is_supply || o.cls == CLASS_SORCERER || (is_farm && my_max_mp >= 8) {
                    bonus += if is_farm { 580.0 } else if fwd_march_ok && is_cohort_climber { 130.0 } else if fwd_march_ok { 70.0 } else { 0.0 };
                }
            }
        }
        // In SafeFarm, Band anchors an open 4-cross hub DIAGONAL (±1, ±1) to sandbag so TWO + cross neighbors
        // sit directly inside 0|0x80 (#15/#18) Chebyshev-1 cast range AND all 4 receive free MP every turn!
        if is_band && farm_hub_active {
            bonus += (open_cross as f32) * 180.0;
            if let Some((sx, sy)) = sb_pos {
                let dx = tx.abs_diff(sx);
                let dy = ty.abs_diff(sy);
                let d_sb = dx + dy;
                if dx == 1 && dy == 1 {
                    bonus += 580.0; // Ideal diagonal Band hub: 2 orthogonal neighbors touch sandbag, 2 touch range-2!
                } else if d_sb == 2 || d_sb == 3 {
                    bonus += 320.0;
                } else if d_sb == 1 {
                    bonus += 140.0; // Adjacent to confused/no-counter sandbag also puts 2 diagonal neighbors in Chebyshev-1!
                }
            }
        }
        // In SafeFarm, casters & low-MP Band units walk INTO another Band's + cross!
        if farm_hub_active {
            if let Some((bx, by)) = nearest_band_pos {
                let d_prev = manhattan(u.x as usize, u.y as usize, bx, by) as i32;
                let d_now = manhattan(tx, ty, bx, by) as i32;
                if d_prev > 1 && d_prev <= 14 && d_now >= 1 {
                    bonus += ((d_prev - d_now) as f32) * if my_mp_starved || (is_band && u.mp < 20) || (is_supply && u.mp < 24) { 420.0 } else { 150.0 };
                }
            }
        }
        bonus
    };

    let mut range_buf = [NONE; 28];
    let siege_breach_ok = uctx.direct_sprint && !is_escape && !is_farm && !is_regroup;
    let passive_siege_breach = !vip
        && !is_escape
        && !is_farm
        && !is_regroup
        && (siege_breach_ok || (ctx.nearby_charging_enemies == 0 && ctx.pace_ratio >= 0.54))
        && hp_ratio >= (if siege_breach_ok { 0.34 } else { 0.72 })
        && (is_boss_strike || style == PolicyStyle::Assault);

    let boss_in_or_near_exit = ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
        && inp.escape_coords.iter().any(|&(ex, ey)| {
            manhattan(
                sim.units[ctx.boss_slot as usize].x as usize,
                sim.units[ctx.boss_slot as usize].y as usize,
                ex as usize,
                ey as usize,
            ) <= 2
        });
    let is_exit_hold_farm = uctx.specialist_mode == 9;
    let live_turn_1 = inp.turn.saturating_add(1).saturating_add(uctx.sim_turn_offset);
    let live_rem_turns = (ctx.rem_turns - (uctx.sim_turn_offset as i32)).max(1);
    let dir_closeout_early = inp.directive.is_closeout(live_turn_1);
    let live_ours_early = ctx
        .tracked_ours
        .iter()
        .filter(|&&os| sim.units[os as usize].status == status::FIELD)
        .count();
    let killable_foes_early = alive_enemies
        .iter()
        .filter(|&&es| {
            let prot_boss = !inp.rout_victory_only && es == ctx.boss_slot && (inp.exit_bonus_exp > inp.combat_bonus_exp || inp.directive.win_method == 1);
            !prot_boss && !inp.directive.is_keep_alive(es)
        })
        .count();
    let dir_defer_exit = inp.directive.active
        && inp.directive.forbid_early_end()
        && !dir_closeout_early
        && !is_escape
        && live_rem_turns > (ctx.escape_turns_needed + 4).max(6)
        && killable_foes_early >= 2
        && live_ours_early >= 3
        && hp_ratio >= 0.45;
    let suppress_exit_tile = !is_exit_hold_farm
        && !is_escape
        && inp.preferred_victory != 1
        && (dir_defer_exit
            || (live_rem_turns > ctx.finish_buffer + 5
                && (!boss_in_or_near_exit || is_farm)
                && (is_farm || uctx.spare_sandbag || alive_enemies.len() > 3)));

    let eff_sb = if is_farm || uctx.spare_sandbag {
        crate::planner::farm::effective_sandbag_slot(inp, sim, ctx)
    } else {
        ctx.sandbag_slot
    };
    let non_sb_foes = alive_enemies
        .iter()
        .filter(|&&es| {
            let is_pb = !inp.rout_victory_only && es == ctx.boss_slot;
            es != eff_sb && !is_pb
        })
        .count();
    let boss_in_local_reach = !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
        && ctx.tracked_ours.iter().any(|&os| {
            sim.units[os as usize].status == status::FIELD
                && manhattan(
                    sim.units[os as usize].x as usize,
                    sim.units[os as usize].y as usize,
                    sim.units[ctx.boss_slot as usize].x as usize,
                    sim.units[ctx.boss_slot as usize].y as usize,
                ) <= 7
        });
    let boss_xy_opt = if !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
    {
        let bu = &sim.units[ctx.boss_slot as usize];
        Some((bu.x as usize, bu.y as usize))
    } else {
        None
    };
    let npc_boss_exit_floor: u16 = if !is_boss_strike
        && inp.exit_bonus_exp > inp.combat_bonus_exp
        && ctx.escape_reachable
        && !inp.escape_coords.is_empty()
        && !inp.rout_victory_only
        && live_rem_turns > 3
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
    {
        let bu = &sim.units[ctx.boss_slot as usize];
        let bo = sim.officer_of(ctx.boss_slot);
        let bdef = defence_power(bo, bu.morale, &st.items);
        let bterr = sim.terrain_at(st, bu.x as usize, bu.y as usize);
        let mut npc_dmg = 0u32;
        for ns in 0..PLAYER_SLOTS {
            if (st.controllable_mask & (1u16 << ns)) != 0 {
                continue;
            }
            let nu = &sim.units[ns];
            if nu.status != status::FIELD || (nu.flags & unit_flag::CONFUSED) != 0 {
                continue;
            }
            let no = sim.officer_of(ns as u8);
            if no.cls == CLASS_BAND
                || no.cls == CLASS_SUPPLY
                || (no.hp as u32) * 100 < (max_hp(no).max(1) as u32) * 28
            {
                continue;
            }
            let nmp = move_points(no, &st.items) as usize;
            let nrng = if CLASS_ATTACK_TYPE[no.cls as usize] == 1 { 2 } else { 1 };
            if manhattan(nu.x as usize, nu.y as usize, bu.x as usize, bu.y as usize) <= nmp + nrng + 1 {
                let d = physical_damage(
                    attack_power(no, nu.morale, &st.items),
                    bdef,
                    no.cls,
                    bo.cls,
                    bterr,
                    bo.hp,
                    false,
                ) as u32;
                npc_dmg = npc_dmg.saturating_add((d * 135) / 100);
            }
        }
        if npc_dmg > 0 {
            (npc_dmg.min(max_hp(bo) as u32) as u16).saturating_add(140)
        } else {
            0
        }
    } else {
        0
    };
    let local_non_sb_foes = alive_enemies
        .iter()
        .filter(|&&es| {
            let is_pb = !inp.rout_victory_only && es == ctx.boss_slot;
            if es == ctx.sandbag_slot || is_pb {
                return false;
            }
            let eu = &sim.units[es as usize];
            let is_mobile = eu.mode == ai_mode::MOVE_TO || eu.mode == ai_mode::ATTACK_NEAREST;
            if is_mobile {
                ctx.tracked_ours.iter().any(|&os| {
                    sim.units[os as usize].status == status::FIELD
                        && manhattan(
                            sim.units[os as usize].x as usize,
                            sim.units[os as usize].y as usize,
                            eu.x as usize,
                            eu.y as usize,
                        ) <= 12
                })
            } else if let Some((bx, by)) = boss_xy_opt {
                manhattan(bx, by, eu.x as usize, eu.y as usize) <= 5
            } else {
                ctx.tracked_ours.iter().any(|&os| {
                    sim.units[os as usize].status == status::FIELD
                        && manhattan(
                            sim.units[os as usize].x as usize,
                            sim.units[os as usize].y as usize,
                            eu.x as usize,
                            eu.y as usize,
                        ) <= 5
                })
            }
        })
        .count();
    let farm_phase_b = is_farm
        && (non_sb_foes == 0
            || (boss_in_local_reach
                && local_non_sb_foes == 0
                && (uctx.direct_sprint || ctx.rem_turns <= ctx.finish_buffer + 12)));

    let has_any_heal_source = (uctx.rec_dist.is_some() && my_rec_dist < 0xffff)
        || ctx.has_heal_tactic
        || ctx.total_team_hp_items > 0;

    let mut max_safe_prog = 0i32;
    let mut max_any_prog = 0i32;
    if let Some(gd) = uctx.goal_dist {
        if my_dist < 0xffff {
            for &(tx, ty) in &tiles {
                let tidx = ty * st.width + tx;
                let nd = gd[tidx];
                if nd < 0xffff {
                    let p = (my_dist as i32) - (nd as i32);
                    if p > max_any_prog {
                        max_any_prog = p;
                    }
                    if tm.cell_enemy_count[tidx] == 0 && p > max_safe_prog {
                        max_safe_prog = p;
                    }
                }
            }
        }
    }

    let has_safe_exit_pocket = if is_exit_hold_farm && can_exit {
        if let Some(em) = ctx.escape_map.as_deref() {
            let max_pocket_d = if alive_enemies.len() <= 5 { my_mp_u16.max(2) } else { 2 };
            tiles.iter().any(|&(tx, ty)| {
                let tidx = ty * st.width + tx;
                if ctx.escape_cells[tidx] {
                    return false;
                }
                let d_exit = em[tidx];
                if d_exit < 1 || d_exit > max_pocket_d {
                    return false;
                }
                let (in_d, _, atk_n) = estimate_cell_damage(st, sim, tm, slot, tx, ty, NONE);
                in_d == 0 && atk_n == 0
            })
        } else {
            false
        }
    } else {
        false
    };
    let hold_exit_soft = is_exit_hold_farm
        && can_exit
        && live_rem_turns > 3
        && !alive_enemies.is_empty()
        && hp_ratio >= 0.58
        && has_safe_exit_pocket;

    for &(tx, ty) in &tiles {
        let tidx = ty * st.width + tx;
        if ctx.escape_cells[tidx] {
            let vip_near_exit = uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(vx, vy, tx, ty) <= 6);
            if !can_exit && inp.escape_coords.len() <= 2 && (is_escape || vip_near_exit) {
                continue;
            }
            if can_exit && (suppress_exit_tile || hold_exit_soft) {
                continue;
            }
        }
        // Defer premature ends_battle duel triggers during SafeFarm OR spare_sandbag sweep OR normal sweep OR exit-bonus maps when clock is ample
        let spare_sb = is_farm || uctx.spare_sandbag;
        let defer_exit_duel_global = !is_boss_strike
            && !is_special_win
            && inp.exit_bonus_exp > inp.combat_bonus_exp
            && ctx.escape_reachable
            && !inp.escape_coords.is_empty()
            && live_rem_turns > 3;
        let defer_ending_duel = spare_sb
            || defer_exit_duel_global
            || (!is_special_win
                && !is_boss_strike
                && !is_escape
                && !ctx.pace_tight
                && alive_enemies.len() >= 2
                && ctx.rem_turns > ctx.finish_buffer + 6);
        let mut mobile_duel_avoid_pen = 0.0f32;
        if defer_ending_duel {
            let mut adj_ends = false;
            for d in &my_duels {
                let ends_here = d.ends_battle || (spare_sb && d.is_defect && alive_enemies.len() <= 2);
                if !ends_here {
                    continue;
                }
                let eu = &sim.units[d.enemy_slot as usize];
                let vip_live_threatened = !spare_sb
                    && ctx.leader_slot != NONE
                    && sim.units[ctx.leader_slot as usize].status == status::FIELD
                    && {
                        let vu = &sim.units[ctx.leader_slot as usize];
                        let vo = sim.officer_of(ctx.leader_slot);
                        if (vo.hp as f32) / (max_hp(vo).max(1) as f32) >= 0.45 {
                            false
                        } else {
                            let eo = sim.officer_of(d.enemy_slot);
                            let emp = if eu.mode == ai_mode::HOLD { 0 } else { move_points(eo, &st.items) as usize };
                            let erng = if CLASS_RANGE[eo.cls as usize] >= 2 { 2 } else { 1 };
                            manhattan(vu.x as usize, vu.y as usize, eu.x as usize, eu.y as usize) <= emp + erng
                        }
                    };
                if vip_live_threatened {
                    continue;
                }
                let dm = manhattan(tx, ty, eu.x as usize, eu.y as usize);
                if dm == 1 {
                    adj_ends = true;
                    break;
                }
                // If an ending-duel foe is mobile/charging or WAIT (e.g. #3 Sindo Chunyu Qiong!), stay outside its
                // enemy-phase walk+adjacent reach during ExitHoldFarm / spare_sb / exit-bonus Escape so it cannot walk up and prematurely end the battle!
                if (is_exit_hold_farm || is_farm || defer_exit_duel_global || (uctx.spare_sandbag && inp.exit_bonus_exp > inp.combat_bonus_exp))
                    && d.ends_battle
                    && eu.mode != ai_mode::HOLD
                    && (eu.flags & unit_flag::CONFUSED) == 0
                {
                    let emp = move_points(sim.officer_of(d.enemy_slot), &st.items) as usize;
                    if dm <= emp + 2 {
                        let grad = ((emp + 3).saturating_sub(dm) as f32) * 1_400.0;
                        mobile_duel_avoid_pen = mobile_duel_avoid_pen.min(-6_000.0 - grad);
                    }
                }
            }
            if adj_ends && tiles.len() > 1 {
                continue;
            }
        }

        let t_def = terrain_defence(sim.terrain_idx(st, tidx)) as f32;
        let is_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, tx, ty);
        let (in_dmg, max_hit, attackers) = estimate_cell_damage(st, sim, tm, slot, tx, ty, NONE);
        let has_ctrl = tm.cell_has_control[tidx] != 0;
        let eff_dmg = (in_dmg as f32) * (if vip && !is_escape { 1.25 } else { 1.0 }) * (if attackers >= 2 { 1.10 } else { 1.0 });
        let allow_risky_breach = passive_siege_breach
            || nonvip_near_special
            || (!vip && guarded_vsw_any && uctx.direct_sprint && hp_ratio >= 0.42)
            || (ctx.hold_boss_cleanup && !vip && !is_escape && !is_farm && !is_regroup && hp_ratio >= 0.45 && (is_boss_strike || style == PolicyStyle::Assault))
            || (!vip
                && !is_escape
                && !is_farm
                && !is_regroup
                && (is_boss_strike || (style == PolicyStyle::Assault && hp_ratio >= 0.42))
                && (ctx.rem_turns <= ctx.finish_buffer + 10 || ctx.pace_ratio >= 0.62 || alive_enemies.len() <= 6));
        let vip_esc_near_exit = is_escape
            && can_exit
            && my_dist <= my_mp_u16.saturating_mul(if uctx.direct_sprint { 3 } else { 2 }).saturating_add(2);
        let vip_esc_one_turn = is_escape && can_exit && my_dist <= my_mp_u16;
        let esc_cautious = is_escape && zero_items && !vip_esc_one_turn && !uctx.direct_sprint;
        let vip_solo_1v1 = vip
            && vip_solo_combatant
            && alive_enemies.len() == 1
            && !is_escape
            && !is_farm
            && (hp_ratio >= 0.72 || ctx.rem_turns <= 6 || ctx.all_rec_coords.is_empty());
        let vip_lethal_r = if is_escape {
            if vip_esc_one_turn {
                0.95
            } else if uctx.direct_sprint {
                if hp_ratio >= 0.72 { 0.78 } else if hp_ratio >= 0.50 { 0.66 } else { 0.50 }
            } else if esc_cautious {
                if hp_ratio < 0.70 { 0.48 } else { 0.62 }
            } else if hp_ratio < 0.65 {
                0.48
            } else {
                0.64
            }
        } else if vip_solo_1v1 {
            0.94
        } else if hp_ratio < 0.65 {
            0.50
        } else {
            0.60
        };
        let vip_single_mult = if is_escape {
            if vip_esc_one_turn { 1.05 } else if uctx.direct_sprint { 1.22 } else if esc_cautious { 1.48 } else { 1.32 }
        } else if vip_solo_1v1 {
            1.12
        } else {
            1.65
        };
        let fragile_support = (uctx.support_safe && (is_band || is_supply || o.cls == CLASS_SORCERER))
            || (zero_items && (is_band || is_supply));
        let lethal = if vip || dedicated_nonvip_exiter {
            eff_dmg >= (o.hp as f32) * vip_lethal_r
                || (max_hit as f32) * vip_single_mult >= (o.hp as f32)
                || (u.morale < 35 && (attackers > 0 || has_ctrl))
        } else if fragile_support && !is_escape && !nonvip_near_special {
            eff_dmg >= (o.hp as f32) * 0.72 || (max_hit as f32) * 1.25 >= (o.hp as f32)
        } else {
            eff_dmg >= (o.hp as f32) * (if nonvip_near_special { 1.18 } else if allow_risky_breach && ctx.hold_boss_cleanup { 1.95 } else if allow_risky_breach { 1.45 } else if is_boss_strike { 1.15 } else { 0.92 })
        };

        let vip_is_special_runner = is_special_win
            && ctx.all_switch_mask == 0
            && ctx.leader_slot != NONE
            && ((uctx.special_runner_mask >> ctx.leader_slot) & 1) != 0;
        let special_bodyguard = is_special_win
            && ctx.all_switch_mask == 0
            && !vip
            && !is_special_runner
            && uctx.special_runner_mask != 0
            && !vip_is_special_runner
            && (!uctx.vip_threateners.is_empty() || uctx.vip_hp_ratio < 0.72);
        let is_zoc_intercept = (is_escape || vip_is_special_runner || special_bodyguard)
            && !vip
            && !dedicated_nonvip_exiter
            && !inp.any_ally_exit
            && uctx.vip_pos.map_or(false, |(vx, vy)| {
                let d_vip = manhattan(tx, ty, vx, vy);
                let std_zoc = d_vip <= 5
                    && uctx.role_plan.vip_pursuers.iter().any(|&ps| {
                        let pu = &sim.units[ps as usize];
                        pu.status == status::FIELD
                            && manhattan(tx, ty, pu.x as usize, pu.y as usize) == 1
                            && 1 < manhattan(vx, vy, pu.x as usize, pu.y as usize)
                    });
                let rear_zoc = is_esc_rearguard
                    && !is_band
                    && !is_supply
                    && d_vip <= 7
                    && alive_enemies.iter().any(|&es| {
                        let eu = &sim.units[es as usize];
                        (eu.flags & unit_flag::CONFUSED) == 0
                            && eu.mode != ai_mode::HOLD
                            && manhattan(vx, vy, eu.x as usize, eu.y as usize) <= 8
                            && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                            && 1 < manhattan(vx, vy, eu.x as usize, eu.y as usize)
                    });
                std_zoc || rear_zoc
            });

        let mut pos_sc = mobile_duel_avoid_pen;
        let mut lethal_pen = 0.0f32;
        let is_farm_sweep = is_farm && non_sb_foes > 0;
        if lethal {
            lethal_pen = if vip || dedicated_nonvip_exiter {
                if is_escape { 12_500.0 + eff_dmg * 3.0 } else { 15_000.0 + eff_dmg * 4.0 }
            } else if nonvip_near_special {
                950.0 + eff_dmg * 0.55
            } else if is_zoc_intercept && is_esc_rearguard {
                (4_400.0 + eff_dmg * 2.0) * 0.08
            } else if is_zoc_intercept {
                (4_400.0 + eff_dmg * 2.0) * 0.22
            } else if allow_risky_breach {
                340.0 + eff_dmg * 0.35
            } else {
                4_400.0 + eff_dmg * 2.0
            };
            pos_sc -= lethal_pen;
        } else {
            if vip && has_ctrl && !is_escape {
                pos_sc -= if hp_ratio < 0.60 { 1_300.0 } else { 550.0 };
            }
            let vip_safe_farm_chip = vip && is_farm && attackers <= 1 && eff_dmg < (o.hp as f32) * 0.25 && hp_ratio >= 0.72;
            let small_squad_healthy_vip = vip
                && (ctx.tracked_ours.len() <= 3 || (vip_needs_lv && ctx.tracked_ours.len() <= 4))
                && hp_ratio >= 0.78
                && attackers == 1
                && (o.hp as f32) - eff_dmg >= (mh as f32) * 0.56;
            if (vip || dedicated_nonvip_exiter) && attackers >= 2 {
                pos_sc -= if is_escape && can_exit {
                    if vip_esc_one_turn {
                        600.0 + ((attackers - 2) as f32) * 400.0
                    } else if esc_cautious {
                        2_400.0 + ((attackers - 2) as f32) * 950.0
                    } else {
                        1_950.0 + ((attackers - 2) as f32) * 850.0
                    }
                } else if is_escape {
                    1_800.0 + ((attackers - 2) as f32) * 750.0
                } else {
                    2_400.0 + ((attackers - 2) as f32) * 850.0
                };
            } else if vip
                && attackers >= 1
                && ctx.tracked_ours.len() >= 3
                && !small_squad_healthy_vip
                && !is_escape
                && !vip_safe_farm_chip
                && !(vip_solo_combatant && (is_boss_strike || ctx.hold_boss_cleanup))
                && !(has_active_defect && alive_enemies.len() <= 2)
            {
                pos_sc -= if is_safe_kite { 1_450.0 } else { 720.0 };
            }
            let vip_dmg_mult = if is_escape {
                if esc_cautious {
                    if hp_ratio < 0.78 { 4.2 } else { 2.8 }
                } else if zero_items && !vip_esc_near_exit {
                    1.15
                } else {
                    0.45
                }
            } else if vip_safe_farm_chip {
                0.20
            } else {
                0.70
            };
            pos_sc -= eff_dmg * (if vip || dedicated_nonvip_exiter { vip_dmg_mult } else if is_nonvip_special_runner { 0.06 } else if passive_siege_breach { 0.10 } else if is_support { 0.50 } else if is_baiter { 0.12 } else { threat_w });
            let solo_boss_cleanup = alive_enemies.len() <= 2
                && ((ctx.boss_slot != NONE && !inp.rout_victory_only) || alive_enemies.len() == 1);
            if !vip
                && zero_items
                && has_any_heal_source
                && !is_escape
                && !allow_risky_breach
                && !is_zoc_intercept
                && !is_boss_strike
                && !ctx.hold_boss_cleanup
                && !solo_boss_cleanup
                && hp_ratio < 0.45
                && attackers >= 1
                && (o.hp as f32) - eff_dmg < (mh as f32) * 0.28
            {
                pos_sc -= 1_850.0; // Wounded 0-item frontliner steps back ONLY when a real heal/recovery source exists!
            }
            if !vip && attackers >= 2 {
                pos_sc -= ((attackers - 1) as f32) * (if is_nonvip_special_runner {
                    45.0
                } else if is_baiter {
                    1_700.0
                } else if is_regroup {
                    1_850.0
                } else if is_zoc_intercept {
                    180.0
                } else if allow_risky_breach {
                    160.0
                } else if is_boss_direct {
                    380.0
                } else if is_boss_strike {
                    680.0
                } else if is_escape {
                    if zero_items { 720.0 } else { 260.0 }
                } else if is_safe_kite {
                    1_850.0
                } else if style == PolicyStyle::Phalanx || is_farm_sweep {
                    1_450.0
                } else if is_siege_push {
                    420.0
                } else {
                    700.0
                });
                if is_escape
                    && !can_exit
                    && !is_zoc_intercept
                    && my_mp_u16 > vip_mp
                    && uctx.vip_pos.map_or(false, |(vx, vy)| {
                        let d_v = manhattan(tx, ty, vx, vy);
                        if zero_items {
                            d_v > 6
                        } else {
                            alive_enemies.len() >= 5 && d_v > 9
                        }
                    })
                {
                    pos_sc -= if zero_items { 1_400.0 } else { 1_150.0 }; // Fast cavalry escorts hold convoy cohesion instead of solo-dying 10+ tiles away!
                }
            }
            if attackers > 0 && u.morale < (if vip { 46 } else { 34 }) {
                pos_sc -= (if vip { 55.0 } else { 22.0 }) * ((46u8.saturating_sub(u.morale)) as f32);
            }
            // Surgical BAIT_SAFE / BREACHER pull-edge: multi-unit passive garrison pull only (never during boss cleanup!)
            let max_pull = uctx.role_plan.breach_edge_max_atk;
            if is_baiter
                || (is_breacher
                    && ctx.nearby_charging_enemies == 0
                    && !is_escape
                    && (!is_farm || is_farm_sweep)
                    && !is_regroup
                    && !is_boss_strike
                    && !ctx.hold_boss_cleanup
                    && alive_enemies.len() >= 3)
            {
                if attackers >= 1 && attackers <= max_pull && (o.hp as f32) - eff_dmg >= (mh as f32) * 0.44 {
                    let single_pull_bonus = if !ctx.has_band_unit && !ctx.has_area_heal && attackers == 1 { 300.0 } else { 0.0 };
                    pos_sc += (if is_baiter { 880.0 } else { 420.0 }) + single_pull_bonus + t_def * 8.0 + if is_rec { 280.0 } else { 0.0 };
                }
            } else if is_bait {
                if attackers >= 1 {
                    pos_sc -= 1_900.0;
                } else {
                    pos_sc += 360.0;
                }
            } else if attackers == 0 {
                if vip && alive_enemies.len() >= 2 && !is_escape && !is_farm {
                    pos_sc += if is_boss_strike { 680.0 } else { 520.0 };
                } else if vip && esc_cautious {
                    pos_sc += 850.0;
                }
                if is_regroup {
                    pos_sc += 320.0;
                }
                if !is_boss_strike && !is_escape && !passive_siege_breach && has_any_heal_source && hp_ratio < (if vip { 0.68 } else { 0.45 }) {
                    pos_sc += if zero_items && !vip { 520.0 } else { 240.0 };
                }
            }
        }

        // Recovery-tile castle gate rotation: healthy BREACHERs hold the gate; Support/wounded allies vacate it!
        if tidx < uctx.role_plan.boss_gate_cells.len() && uctx.role_plan.boss_gate_cells[tidx] {
            if is_band || is_supply || (!vip && is_role_support) {
                pos_sc -= 2_400.0; // Support units MUST never block a 1-tile bridge/gate in front of a fortress boss!
            } else if is_breacher && hp_ratio >= 0.50 {
                pos_sc += 480.0;
            } else if !vip && hp_ratio < 0.36 {
                pos_sc -= 1_150.0;
            }
        }

        let has_safe_rec_tile = uctx.rec_dist.is_some() && my_rec_dist < 0xffff;
        let has_zero_dmg_tac_self = castable[..castable_len].iter().any(|&t| (15..=20).contains(&t) || t >= 30);
        let needs_rec_shuttle = (zero_items || farm_phase_b)
            && has_safe_rec_tile
            && !is_escape
            && !is_boss_strike
            && !passive_siege_breach
            && (!ctx.hold_boss_cleanup || is_farm)
            && !ctx.pace_tight
            && if farm_phase_b {
                let melee_farm_shuttle = !has_zero_dmg_tac_self && !is_band && !is_supply;
                ctx.rem_turns > ctx.finish_buffer + 3
                    && !ctx.all_rec_coords.is_empty()
                    && ((vip && hp_ratio < 0.80)
                        || (!vip && hp_ratio < (if melee_farm_shuttle { 0.72 } else { 0.64 })))
            } else {
                (vip && hp_ratio < 0.72) || (!vip && hp_ratio < 0.54)
            };

        let zero_item_fortress = (zero_items || is_fortress_hold) && !is_escape && !is_boss_strike && !ctx.hold_boss_cleanup && !ctx.pace_tight;
        pos_sc += t_def
            * (if is_fortress_hold {
                if attackers > 0 { 22.0 } else { 14.0 }
            } else if attackers > 0 {
                if zero_item_fortress { 11.5 } else { 6.0 }
            } else if zero_item_fortress {
                4.2
            } else {
                2.0
            });
        if is_rec {
            if is_fortress_hold {
                pos_sc += if vip { 1_850.0 } else if hp_ratio < 0.85 { 1_550.0 } else { 1_150.0 };
            } else if needs_rec_shuttle && attackers == 0 {
                pos_sc += 950.0; // Park wounded 0-item unit on safe village/fort to heal +20% HP/turn!
            } else if zero_item_fortress && (hp_ratio < 0.92 || attackers > 0) {
                pos_sc += if hp_ratio < 0.75 { 680.0 } else { 340.0 };
            } else if !is_escape && (hp_ratio < 0.90 || u.morale < 75) {
                pos_sc += if hp_ratio < 0.60 { 420.0 } else { 180.0 };
            }
        }
        pos_sc += band_cross_bonus(tx, ty);
        if is_tactic_burn {
            if attackers > 0 || lethal {
                pos_sc -= 9_500.0; // TacticBurn NEVER enters live enemy threat range!
            }
            if band_cross_bonus(tx, ty) > 0.0 {
                pos_sc += 1_450.0; // Lock Band MP battery cluster during zero-risk TacticBurn!
            }
        }
        if is_farm && farm_phase_b && !is_tactic_burn {
            // Wakeup-safe SafeFarm geometry:
            // - Against HOLD melee sandbags (or fully 4-side boxed mobile melee), diagonal (|dx|==1,|dy|==1) is 100% IMMUNE!
            // - Against unboxed MOBILE confused enemies, wakeup moves e_move tiles and hits d <= e_move+1 -> keep fragile/VIP outside!
            let sb_on_rec = ctx.sandbag_slot != NONE
                && sim.units[ctx.sandbag_slot as usize].status == status::FIELD
                && crate::engine::ai::on_recovery_terrain_sim(
                    st,
                    sim,
                    sim.units[ctx.sandbag_slot as usize].x as usize,
                    sim.units[ctx.sandbag_slot as usize].y as usize,
                );
            let has_ranged_farm_tac = castable[..castable_len].iter().any(|&t| {
                (15..=20).contains(&t)
                    || (sb_on_rec && t <= 14 && TACTIC_MP[t as usize] <= 6 && (vip || lv99_rank <= 1))
            });
            for &es in &alive_enemies {
                let eu = &sim.units[es as usize];
                let eo = sim.officer_of(es);
                if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17 {
                    continue;
                }
                let is_conf = (eu.flags & unit_flag::CONFUSED) != 0;
                let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
                let e_range = CLASS_RANGE[eo.cls as usize] as usize;
                let is_hold_melee = eu.mode == ai_mode::HOLD && e_at == 0;
                let is_mobile_melee = eu.mode != ai_mode::HOLD && (e_at == 0 || e_at == 2 || e_at == 5);
                if (e_at == 1 || e_at == 4)
                    && !is_support
                    && (!vip || (e_at == 1 && !lethal && attackers == 0 && hp_ratio >= 0.72))
                    && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                {
                    pos_sc += 1_800.0; // Orthogonally box Archer/Catapult (0 damage & 0 counter at d=1!)
                }
                if !is_conf && !is_hold_melee && !is_mobile_melee {
                    continue;
                }
                let ex = eu.x as usize;
                let ey = eu.y as usize;
                let dx_e = tx.abs_diff(ex);
                let dy_e = ty.abs_diff(ey);
                let d_e = dx_e + dy_e;
                let e_mt = sim.move_type_of(eu);
                let mut open_ortho_sides = 0u8;
                if eu.mode != ai_mode::HOLD {
                    for dir in 0..4usize {
                        if let Some((nx, ny)) = neighbour(st, ex, ey, dir) {
                            if move_cost(e_mt, sim.terrain_at(st, nx, ny)) < 100 {
                                let occ = sim.unit_at(st, nx, ny);
                                let boxed_here = (occ != NONE && side_of(occ) && occ != slot && !ctx.is_vip(occ))
                                    || (!vip && !is_support && tx == nx && ty == ny);
                                if !boxed_here {
                                    open_ortho_sides += 1;
                                }
                            }
                        }
                    }
                }
                // VIP never trusts a temporary ally box against a MOBILE enemy (a tank might move after VIP acts!)
                let e_boxed = eu.mode == ai_mode::HOLD || (!vip && open_ortho_sides == 0);
                let e_move = if e_boxed { 0usize } else { move_points(eo, &st.items) as usize };
                let safe_diag_caster = (is_hold_melee || (e_boxed && e_at == 0) || (is_conf && !vip && has_ranged_farm_tac && lv99_rank <= 1))
                    && dx_e == 1
                    && dy_e == 1;
                if safe_diag_caster {
                    if has_ranged_farm_tac && o.level < 99 {
                        pos_sc += 1_350.0
                            + if lv99_rank == 0 {
                                1_450.0
                            } else if vip {
                                1_350.0
                            } else {
                                0.0
                            }; // Diagonal tile next to HOLD/boxed/confused melee is immune & in #0/#5/#15/#18 range!
                    } else {
                        let other_has_ctrl = ctx.tracked_ours.iter().any(|&os| {
                            if os == slot || sim.units[os as usize].status != status::FIELD {
                                return false;
                            }
                            let oo = sim.officer_of(os);
                            if oo.level >= 99 || sim.units[os as usize].mp < 4 {
                                return false;
                            }
                            let mut obuf = [0u8; TACTIC_COUNT];
                            let olen = castable_tactics_into(oo, sim.units[os as usize].mp, &st.learn, &mut obuf);
                            obuf[..olen].iter().any(|&t| (15..=20).contains(&t))
                        });
                        if other_has_ctrl {
                            pos_sc -= 2_400.0; // Vacate immune diagonal tile when out of MP / Lv.99 so next climber rotates in!
                        } else if vip || is_support {
                            pos_sc += 950.0;
                        }
                    }
                }
                // Always evaluate wake_dmg using morale.max(75) so temporary #18 morale drops never trick fragile units into lethal tiles!
                let wake_dmg = if e_at == 0 || e_at == 1 || e_at == 2 || e_at == 4 || e_at == 5 {
                    physical_damage(
                        attack_power(eo, eu.morale.max(75), &st.items),
                        defence_power(o, u.morale, &st.items),
                        eo.cls,
                        o.cls,
                        sim.terrain_idx(st, tidx),
                        o.hp,
                        false,
                    ) as f32
                } else {
                    480.0
                };
                let crit_safe_box = !vip && !is_band && !is_supply && hp_ratio >= 0.70 && wake_dmg < (o.hp as f32) * 0.55;
                let has_confuse_self = castable[..castable_len].iter().any(|&t| (15..=17).contains(&t));
                let healthy_mobile_confuser = !vip && has_confuse_self && hp_ratio >= 0.75 && wake_dmg < (o.hp as f32) * 0.68;
                let is_box_blocker = crit_safe_box
                    && is_mobile_melee
                    && d_e == 1
                    && (is_conf || open_ortho_sides <= 2 || ((non_sb_foes == 0 || alive_enemies.len() <= 2) && wake_dmg < (o.hp as f32) * 0.55));
                if is_box_blocker {
                    pos_sc += 2_600.0; // Tanky non-VIP unit orthogonally boxes mobile sandbag (0 movement on wakeup!)
                }
                if !is_conf && !is_hold_melee {
                    if is_mobile_melee && d_e <= e_move + 1 && (vip || (!crit_safe_box && !healthy_mobile_confuser)) {
                        pos_sc -= if vip { 12_500.0 } else { 4_800.0 }; // Never walk fragile/VIP/non-confuse units into an AWAKE mobile sandbag!
                    }
                    continue;
                }
                let in_wake_hit = if e_at == 1 || e_at == 4 {
                    // Archer (min range 2): harmless at manhattan == 1 when boxed/HOLD!
                    is_conf && d_e >= 2 && d_e <= e_move + e_range.max(2)
                } else if e_boxed {
                    // HOLD or fully boxed melee: hits ONLY orthogonal adjacency (d_e == 1)!
                    d_e == 1
                } else {
                    // Unboxed mobile confused melee: on wakeup walks up to e_move tiles and strikes d_e <= e_move + 1!
                    d_e <= e_move + 1
                };
                if in_wake_hit && !is_box_blocker && !(is_conf && healthy_mobile_confuser && d_e <= 2) {
                    let wake_lethal = wake_dmg >= (o.hp as f32) * (if vip { 0.58 } else if !e_boxed { 0.65 } else { 0.75 });
                    let has_poke_sustain = !ctx.all_rec_coords.is_empty() || ctx.has_heal_tactic || ctx.has_area_heal;
                    let conf_hold_zero_mp_poke = is_conf
                        && is_hold_melee
                        && d_e == 1
                        && !is_support
                        && o.level < 99
                        && (vip || lv99_rank <= 1)
                        && (eo.level >= o.level || !has_ranged_farm_tac)
                        && hp_ratio >= 0.78
                        && wake_dmg < (o.hp as f32) * 0.50;
                    let early_vip_hold_poke = vip
                        && o.level < 12
                        && is_hold_melee
                        && d_e == 1
                        && !ctx.all_rec_coords.is_empty()
                        && hp_ratio >= 0.85
                        && wake_dmg < (o.hp as f32) * 0.62;
                    let safe_hold_melee_poke = conf_hold_zero_mp_poke
                        || early_vip_hold_poke
                        || (is_hold_melee
                            && d_e == 1
                            && !is_support
                            && !has_ranged_farm_tac
                            && has_poke_sustain
                            && hp_ratio >= (if vip { 0.76 } else { 0.78 })
                            && wake_dmg < (o.hp as f32) * (if vip { 0.48 } else { 0.62 }));
                    let hold_ortho_ban = is_hold_melee
                        && d_e == 1
                        && !safe_hold_melee_poke
                        && (vip || is_support || has_ranged_farm_tac || wake_dmg >= (o.hp as f32) * 0.35);
                    let wake_fragile = !safe_hold_melee_poke
                        && (is_support
                            || (vip && (hp_ratio < 0.85 || wake_dmg >= (o.hp as f32) * 0.34))
                            || hp_ratio < 0.72
                            || wake_dmg >= (o.hp as f32) * 0.56
                            || hold_ortho_ban);
                    if wake_lethal || hold_ortho_ban {
                        pos_sc -= if vip { 18_000.0 } else if hold_ortho_ban { 16_000.0 } else { 5_500.0 };
                    } else if wake_fragile {
                        if d_e == 1 || vip || is_support {
                            pos_sc -= if vip { 4_500.0 } else if is_support { 2_800.0 } else { 2_400.0 };
                        } else {
                            pos_sc -= 1_200.0;
                        }
                    }
                }
            }
        }
        if is_farm && ctx.sandbag_slot != NONE && sim.units[ctx.sandbag_slot as usize].status == status::FIELD {
            let sbu = &sim.units[ctx.sandbag_slot as usize];
            let sbo = sim.officer_of(ctx.sandbag_slot);
            if ctx.sandbag_slot != ctx.boss_slot
                && ctx.boss_slot != NONE
                && !inp.rout_victory_only
                && sim.units[ctx.boss_slot as usize].status == status::FIELD
                && matches!(sim.units[ctx.boss_slot as usize].mode, ai_mode::WAIT | ai_mode::HOLD)
            {
                let bu = &sim.units[ctx.boss_slot as usize];
                let guard_r = if bu.mode == ai_mode::HOLD { 2 } else { 5 };
                if manhattan(tx, ty, bu.x as usize, bu.y as usize) <= guard_r {
                    pos_sc -= 2_800.0; // Never pull a sleeping WAIT/HOLD boss while farming a safe sandbag!
                }
            }
            let sb_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, sbu.x as usize, sbu.y as usize);
            let sb_mhp = max_hp(sbo).max(1) as u32;
            let sb_wants_rec = non_sb_foes == 0
                && !sb_on_rec
                && !ctx.all_rec_coords.is_empty()
                && (sbo.hp as u32) * 100 <= sb_mhp * 45;
            let nearest_rec_to_sb = if sb_wants_rec {
                ctx.all_rec_coords
                    .iter()
                    .copied()
                    .min_by_key(|&(rx, ry)| manhattan(rx, ry, sbu.x as usize, sbu.y as usize))
            } else {
                None
            };
            if let Some((nrx, nry)) = nearest_rec_to_sb {
                if tx == nrx && ty == nry {
                    pos_sc -= 2_200.0; // Vacate nearest recovery tile so wounded sandbag walks on and heals +200 HP/turn!
                }
            }
            let blocks_sb_to_rec = nearest_rec_to_sb.map_or(false, |(nrx, nry)| {
                manhattan(tx, ty, nrx, nry) < manhattan(sbu.x as usize, sbu.y as usize, nrx, nry)
            });
            if non_sb_foes == 0 && !is_band && !is_supply {
                if sb_on_rec && !lethal && manhattan(tx, ty, sbu.x as usize, sbu.y as usize) == 1 {
                    pos_sc += 1_450.0; // Park adjacent to regenerating recovery-tile sandbag for steady farming!
                } else if (3..=5).contains(&sbo.cls) && !blocks_sb_to_rec && manhattan(tx, ty, sbu.x as usize, sbu.y as usize) == 1 {
                    pos_sc += 1_400.0; // Orthogonally box min-range-2 archer (0 movement + 0 attacks possible!)
                } else if !sb_on_rec && !sb_wants_rec && is_rec && eff_dmg < 180.0 && !lethal {
                    pos_sc += 1_150.0; // Tank/VIP stands on recovery tile (+200 HP/T > incoming dmg) for immortal trade loop!
                }
            } else if non_sb_foes == 0 && is_supply && !lethal && attackers == 0 {
                let d_sb = manhattan(tx, ty, sbu.x as usize, sbu.y as usize);
                if (2..=4).contains(&d_sb) {
                    pos_sc += 950.0; // Park Supply Wagon right behind frontline farmers for instant #24/#33 heals (+12 EXP/turn!)
                } else if d_sb > 4 {
                    pos_sc -= ((d_sb - 4) as f32) * 140.0;
                }
            }
            if non_sb_foes == 0 && ctx.rem_turns <= 9 && !lethal {
                if let Some(d) = my_duels.iter().find(|d| d.is_defect || d.ends_battle) {
                    let eu = &sim.units[d.enemy_slot as usize];
                    let dd = manhattan(tx, ty, eu.x as usize, eu.y as usize);
                    if (2..=4).contains(&dd) {
                        pos_sc += 1_100.0;
                    } else if dd > 4 {
                        pos_sc -= ((dd - 4) as f32) * 260.0;
                    }
                }
            }
        }

        // Step 3: 0-Item Choke-Point / Low-Frontage Geometry & Split-Army Regroup-to-VIP Subgoals
        if is_choke {
            let f = if tidx < ctx.frontage.len() { ctx.frontage[tidx] } else { 4 };
            if !vip && !is_support {
                if f <= 1 {
                    pos_sc += 480.0;
                } else if f == 2 {
                    pos_sc += 310.0;
                }
                pos_sc += t_def * 12.0;
                if is_rec {
                    pos_sc += 360.0;
                }
                if attackers >= 2 {
                    pos_sc -= ((attackers - 1) as f32) * 1_200.0; // Strictly hold 1-2 tile choke, refuse 3-4 way open surrounds!
                } else if attackers == 1 && (o.hp as f32) - eff_dmg >= (mh as f32) * 0.40 {
                    pos_sc += 280.0; // Ideal 1-on-1 choke defense!
                }
            } else if attackers == 0 {
                pos_sc += 420.0 + t_def * 6.0;
            }
        } else if is_regroup_vip {
            if !vip {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let dv = manhattan(tx, ty, vx, vy);
                    if dv <= 3 {
                        pos_sc += 520.0; // Formed tight shield ring around VIP!
                    } else {
                        pos_sc -= (dv as f32) * 85.0; // Sprint back to rally with VIP!
                    }
                }
            } else {
                // VIP actively rallies toward the nearest healthy allied cluster while staying completely safe!
                let (mut ax_sum, mut ay_sum, mut acnt) = (0usize, 0usize, 0usize);
                for &os in &ctx.tracked_ours {
                    if os == slot || sim.units[os as usize].status != status::FIELD {
                        continue;
                    }
                    let ou = &sim.units[os as usize];
                    ax_sum += ou.x as usize;
                    ay_sum += ou.y as usize;
                    acnt += 1;
                }
                if acnt > 0 {
                    let acx = ax_sum / acnt;
                    let acy = ay_sum / acnt;
                    let d_prev = manhattan(u.x as usize, u.y as usize, acx, acy) as i32;
                    let d_now = manhattan(tx, ty, acx, acy) as i32;
                    pos_sc += ((d_prev - d_now) as f32) * 145.0;
                }
                if attackers == 0 {
                    pos_sc += 560.0 + t_def * 10.0 + if is_rec { 480.0 } else { 0.0 };
                }
            }
        }

        // Zero-enemy officer-specific ambush activation & unblocking!
        if zero_enemy_ambush {
            for az in &inp.ambushes {
                if az.x1 == 255 {
                    continue;
                }
                let dx = if tx < az.x1 as usize {
                    az.x1 as usize - tx
                } else if tx > az.x2 as usize {
                    tx - az.x2 as usize
                } else {
                    0
                };
                let dy = if ty < az.y1 as usize {
                    az.y1 as usize - ty
                } else if ty > az.y2 as usize {
                    ty - az.y2 as usize
                } else {
                    0
                };
                let dbox = dx + dy;
                if dbox == 0 {
                    let matches = az.officer == NONE_U16 || az.officer == my_id;
                    pos_sc += if matches { 6_500.0 } else { -6_500.0 };
                } else if !matches_zero_ambush && dbox <= 2 {
                    pos_sc -= if dbox == 1 { 2_400.0 } else { 1_300.0 };
                }
            }
        } else if ctx.ambush_threat[tidx] > 0 && alive_enemies.len() >= 2 {
            let thr = ctx.ambush_threat[tidx];
            let boss_immediate_strike = is_boss_strike
                && ctx.boss_slot != NONE
                && sim.units[ctx.boss_slot as usize].status == status::FIELD
                && manhattan(
                    tx,
                    ty,
                    sim.units[ctx.boss_slot as usize].x as usize,
                    sim.units[ctx.boss_slot as usize].y as usize,
                ) <= if atk_range >= 2 { 2 } else { 1 };
            // Never let EscapeDirect casually step into a 4+ unit ambush landmine mid-map unless already near exit!
            let esc_direct_ambush_ok = is_escape && can_exit && uctx.direct_sprint && (thr < 4 || vip_esc_near_exit);
            let all_live_behind_ambush = ctx.all_enemies_in_ambush
                || (ctx.has_area_ambushes
                    && !alive_enemies.is_empty()
                    && alive_enemies.iter().all(|&es| {
                        let eu = &sim.units[es as usize];
                        let eidx = eu.y as usize * st.width + eu.x as usize;
                        ctx.ambush_cells[eidx] || !ctx.non_ambush_reachable[eidx]
                    }));
            let bypass_ambush = esc_direct_ambush_ok
                || (nonvip_near_special && !ctx.has_victory_switches)
                || (all_live_behind_ambush
                    && !ctx.has_victory_switches
                    && !vip
                    && matches!(style, PolicyStyle::Phalanx | PolicyStyle::Assault | PolicyStyle::BossStrike))
                || (siege_breach_ok
                    && !ctx.has_victory_switches
                    && !vip
                    && (style == PolicyStyle::Assault || is_boss_strike))
                || (is_boss_strike && (boss_immediate_strike || thr < 5 || ctx.rem_turns <= ctx.finish_buffer + 3));
            if !bypass_ambush {
                pos_sc -= if is_special_win && ctx.has_victory_switches {
                    8_500.0 // Strictly sweep AROUND ambush boxes while capturing multi-checkpoint victory switches!
                } else if is_escape {
                    if thr >= 4 { 1_450.0 + (thr.min(20) as f32) * 85.0 } else { 260.0 + (thr as f32) * 18.0 }
                } else if is_special_win {
                    260.0 + (thr.min(20) as f32) * 18.0
                } else if is_survive_hold {
                    4_200.0
                } else if vip {
                    2_400.0 + (thr.min(25) as f32) * 100.0
                } else if ctx.nearby_charging_enemies >= 1 || thr >= 8 {
                    1_200.0 + (thr.min(25) as f32) * 130.0
                } else {
                    280.0 + (thr.min(25) as f32) * 45.0
                };
            }
        }
        if !is_escape && ctx.rein_threat[tidx] > 0 {
            let rt = (ctx.rein_threat[tidx].min(6)) as f32;
            pos_sc -= rt * if vip {
                1_150.0
            } else if is_support {
                500.0
            } else {
                110.0
            };
        }

        // Dijkstra progress toward primary objective (unclamped on direct blitz / SpecialWin runners!)
        let mut prog = 0i32;
        let mut choke_pen = 0.0f32;
        if let Some(gd) = uctx.goal_dist {
            let nd = gd[tidx];
            if nd < 0xffff && my_dist < 0xffff {
                let raw_p = (my_dist as i32) - (nd as i32);
                prog = if (is_escape || is_special_win) && !uctx.direct_sprint && !is_nonvip_special_runner {
                    raw_p.clamp(-12, 12)
                } else {
                    raw_p
                };
            }
            // In ESCAPE mode, STRICTLY forbid non-exiter escorts from clogging ANY 1-tile canyon/bridge ahead of VIP,
            // AND reward a single healthy rear-guard non-healer corking a narrow 1-tile pass BEHIND VIP to stall pursuers!
            // Uses RAW ctx.escape_map (not threat-weighted gd) so long detours never hide a 1-tile tunnel!
            if !can_exit && !inp.any_ally_exit && ctx.escape_reachable && !inp.escape_coords.is_empty() {
                let er_slot = ctx
                    .tracked_ours
                    .iter()
                    .copied()
                    .find(|&os| sim.units[os as usize].status == status::FIELD && ctx.can_trigger_exit(inp, os))
                    .unwrap_or(ctx.leader_slot);
                let er_pos = if er_slot != NONE && sim.units[er_slot as usize].status == status::FIELD {
                    let eu = &sim.units[er_slot as usize];
                    Some((eu.x as usize, eu.y as usize))
                } else {
                    uctx.vip_pos
                };
                if let (Some((vx, vy)), Some(ref emap)) = (er_pos, ctx.escape_map.as_ref()) {
                    let raw_vip_d = emap[vy * st.width + vx];
                    let raw_nd = emap[tidx];
                    let vip_mp = if er_slot != NONE && sim.units[er_slot as usize].status == status::FIELD {
                        move_points(sim.officer_of(er_slot), &st.items) as u16
                    } else {
                        5
                    };
                    if raw_vip_d < 0xffff {
                        let f = if tidx < ctx.frontage.len() { ctx.frontage[tidx] } else { 4 };
                        if is_escape {
                            let vip_acted = er_slot != NONE
                                && (sim.units[er_slot as usize].flags & unit_flag::ACTED) != 0;
                            if raw_nd <= raw_vip_d
                                && !vip_acted
                                && manhattan(tx, ty, vx, vy) == 1
                                && !(has_hp_heal_cap && uctx.vip_hp_ratio < 0.88)
                            {
                                choke_pen = 14_000.0;
                                pos_sc -= choke_pen; // Never box in an unacted VIP on equal-or-closer escape tiles!
                            } else if raw_nd < raw_vip_d {
                                let is_vanguard_bridge_push = f <= 2
                                    && my_mp_u16 > vip_mp
                                    && !is_band
                                    && !is_supply
                                    && sim.terrain_idx(st, tidx) == TERRAIN_BRIDGE
                                    && (vip_acted || manhattan(tx, ty, vx, vy) >= 2)
                                    && alive_enemies.iter().any(|&es| {
                                        let eu = &sim.units[es as usize];
                                        emap[eu.y as usize * st.width + eu.x as usize] < raw_nd
                                            && manhattan(tx, ty, eu.x as usize, eu.y as usize) <= 10
                                    });
                                let vip_can_reach_now = !vip_acted && raw_nd.saturating_add(vip_mp) >= raw_vip_d;
                                let slow_blocks_choke = my_mp_u16 <= vip_mp && raw_nd.saturating_add(vip_mp + 2) >= raw_vip_d;
                                let fast_blocks_immediately = vip_acted
                                    && my_mp_u16 > vip_mp
                                    && raw_nd.saturating_add(vip_mp) >= raw_vip_d
                                    && raw_nd.saturating_add(2) >= raw_vip_d;
                                let narrow_corridor_ahead = f <= 2
                                    && !(my_mp_u16 > vip_mp && sim.terrain_idx(st, tidx) == TERRAIN_BRIDGE)
                                    && raw_nd.saturating_add(vip_mp.saturating_mul(3).saturating_add(4)) >= raw_vip_d;
                                let mouth_blocker = f <= 3 && manhattan(tx, ty, vx, vy) <= 2;
                                if !is_vanguard_bridge_push
                                    && ((f <= 2 && (vip_can_reach_now || slow_blocks_choke || fast_blocks_immediately || narrow_corridor_ahead))
                                        || mouth_blocker)
                                {
                                    choke_pen = 14_000.0;
                                    pos_sc -= choke_pen; // Never idle in a 1-tile canyon/bridge where VIP gets locked behind allies!
                                } else if !is_vanguard_bridge_push
                                    && f > 2
                                    && manhattan(tx, ty, vx, vy) == 1
                                    && !(has_hp_heal_cap && uctx.vip_hp_ratio < 0.88)
                                {
                                    pos_sc -= 4_500.0; // Never park 1 tile directly ahead of VIP on the exit route (#12 하비)!
                                } else if !is_vanguard_bridge_push && f > 2 && raw_nd.saturating_add(vip_mp + 2) >= raw_vip_d && manhattan(tx, ty, vx, vy) <= 3 {
                                    pos_sc -= 1_200.0; // Don't clog open road directly in front of VIP!
                                }
                            } else if f <= 2
                                && raw_nd > raw_vip_d
                                && raw_nd <= raw_vip_d.saturating_add(vip_mp + 2)
                                && !has_hp_heal_cap
                                && !is_band
                                && !is_supply
                                && alive_enemies.iter().any(|&es| {
                                    let eu = &sim.units[es as usize];
                                    emap[eu.y as usize * st.width + eu.x as usize] > raw_nd
                                })
                            {
                                pos_sc += 1_350.0; // Cork 1-tile mountain pass behind VIP to physically stall pursuing waves!
                            }
                        } else if raw_nd < raw_vip_d && f <= 2 && manhattan(tx, ty, vx, vy) <= 2 {
                            // Even during Combat/Delayed-Escape turns, NEVER park on a 1-tile bridge directly blocking VIP's exit path!
                            choke_pen = 4_200.0;
                            pos_sc -= choke_pen;
                        }
                    }
                }
            }
        }
        // Reserve duel/defection adjacency tile so non-duelist allies NEVER box out the duelist/defector (#11 팽성, #1, #2, #3)!
        if !is_escape && !inp.duels.is_empty() {
            for d in &inp.duels {
                if d.ally_slot == slot {
                    continue;
                }
                let ends_or_def = d.ends_battle || d.is_defect || d.is_map_unlock;
                if !ends_or_def {
                    continue;
                }
                if sim.units[d.ally_slot as usize].status != status::FIELD
                    || sim.units[d.enemy_slot as usize].status != status::FIELD
                {
                    continue;
                }
                let eu = &sim.units[d.enemy_slot as usize];
                if manhattan(tx, ty, eu.x as usize, eu.y as usize) != 1 {
                    continue;
                }
                let du = &sim.units[d.ally_slot as usize];
                let d_mp = move_points(sim.officer_of(d.ally_slot), &st.items) as usize;
                let duelist_close = manhattan(du.x as usize, du.y as usize, eu.x as usize, eu.y as usize) <= d_mp + 2;
                if !spare_sb && ((is_special_win && duelist_close) || (alive_enemies.len() <= 2 && (du.flags & unit_flag::ACTED) == 0)) {
                    // Closeout / SpecialWin: vacate adjacent tiles around duel/defect target so duelist steps in immediately!
                    pos_sc -= 4_800.0;
                } else if is_farm || alive_enemies.len() <= 2 {
                    // Keep the closest passable adjacent tile to duelist open during SafeFarm so closeout is always 100%!
                    let mut best_tile: Option<(usize, usize)> = None;
                    let mut best_d = 999usize;
                    for dir in 0..4usize {
                        if let Some((ax, ay)) = neighbour(st, eu.x as usize, eu.y as usize, dir) {
                            if move_cost(sim.move_type_of(du), sim.terrain_at(st, ax, ay)) < 100 {
                                let dd = manhattan(ax, ay, du.x as usize, du.y as usize);
                                if dd < best_d {
                                    best_d = dd;
                                    best_tile = Some((ax, ay));
                                }
                            }
                        }
                    }
                    if best_tile == Some((tx, ty)) {
                        pos_sc -= 3_800.0;
                    }
                }
            }
        }
        // Never park on a MAP_CHIP switch tile that requires a DIFFERENT officer (e.g. leader-only bridge switch!)
        if uctx.switch_target.is_none()
            && inp.treasures.iter().any(|tr| {
                tr.is_switch
                    && tr.x as usize == tx
                    && tr.y as usize == ty
                    && tr.who_officer != NONE_U16
                    && tr.who_officer != my_id
            })
        {
            pos_sc -= 4_500.0;
        }
        let guarded_victory_sw = is_special_win
            && ctx.has_victory_switches
            && inp.treasures.iter().any(|tr| {
                tr.is_victory_switch
                    && alive_enemies.iter().any(|&es| {
                        let eu = &sim.units[es as usize];
                        manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize) <= 2
                    })
            });
        let prog_mult = if zero_enemy_ambush {
            if matches_zero_ambush { 280.0 } else { 0.0 }
        } else if is_special_win {
            if uctx.switch_target.is_some() {
                0.0 // Routed purely via switch_pull (strict ambush-avoiding per-switch Dijkstra!)
            } else if is_nonvip_special_runner {
                920.0
            } else if has_active_special_duel {
                480.0
            } else if vip {
                0.0
            } else if ctx.has_victory_switches {
                if guarded_victory_sw { 680.0 } else { 0.0 } // Smash enemies sitting ON/guarding victory switches!
            } else if special_bodyguard {
                110.0
            } else {
                185.0
            }
        } else if is_survive_hold {
            if vip {
                0.0
            } else {
                110.0
            }
        } else if is_escape {
            let (vip_near_exit, escort_lagging) = uctx.vip_pos.map_or((false, false), |(vx, vy)| {
                ctx.escape_map.as_ref().map_or((false, false), |emap| {
                    let vd = emap[vy * st.width + vx];
                    let md = emap[u.y as usize * st.width + u.x as usize];
                    (vd <= 12, vd < 0xffff && md < 0xffff && md > vd.saturating_add(4))
                })
            });
            if can_exit {
                if uctx.direct_sprint && my_dist <= my_mp_u16 * 3 {
                    1_650.0
                } else if my_dist <= my_mp_u16 * 2 {
                    1_450.0
                } else if uctx.direct_sprint {
                    1_150.0
                } else {
                    880.0
                }
            } else if vip || vip_is_nonexiter {
                0.0 // Non-exiter VIP & bodyguards (e.g. #23 Xinyang1 where a dedicated messenger holds the exit) defend/evade rather than deserting VIP!
            } else if is_esc_rearguard && !is_band && !is_supply && !has_hp_heal_cap {
                35.0 // Rearguard escorts screen pursuers instead of racing ahead of VIP!
            } else if has_hp_heal_cap || is_supply {
                if escort_lagging { 560.0 } else { 320.0 } // Healers stay tight with VIP convoy toward exit!
            } else if !is_band && !is_supply && (uctx.vip_threateners.is_empty() || vip_near_exit || escort_lagging) {
                let vip_mp = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
                    move_points(sim.officer_of(ctx.leader_slot), &st.items) as u16
                } else {
                    4
                };
                if escort_lagging { 620.0 } else if vip_near_exit { 440.0 } else if my_mp_u16 >= vip_mp { 460.0 } else if zero_items { 320.0 } else { 220.0 }
            } else if !uctx.vip_threateners.is_empty() {
                if zero_items { 110.0 } else { 45.0 }
            } else {
                if vip_near_exit || escort_lagging { 380.0 } else if zero_items { 180.0 } else { 140.0 }
            }
        } else if needs_rec_shuttle {
            0.0 // Wounded 0-item unit rotates back to recovery terrain while healthy allies hold the line!
        } else if is_boss_strike {
            if vip {
                if vip_solo_combatant || (ctx.rem_turns <= 6 && ctx.tracked_ours.len() <= 4 && !lethal) {
                    140.0
                } else {
                    14.0
                }
            } else if is_boss_direct {
                380.0
            } else if ctx.rem_turns <= ctx.finish_buffer + 8 {
                320.0
            } else {
                215.0
            }
        } else if is_farm {
            let has_ctrl_tac = castable[..castable_len].iter().any(|&t| (15..=20).contains(&t));
            let has_area_tac = castable[..castable_len].iter().any(|&t| t >= 30);
            if !farm_phase_b {
                let all_non_sb_hold = alive_enemies.iter().all(|&es| {
                    let is_pb = !inp.rout_victory_only && es == ctx.boss_slot;
                    if es == ctx.sandbag_slot || is_pb {
                        return true;
                    }
                    let eu = &sim.units[es as usize];
                    eu.mode == ai_mode::HOLD || (eu.flags & unit_flag::CONFUSED) != 0
                });
                if vip {
                    if !zero_items && vip_needs_lv && hp_ratio >= 0.78 && !lethal && ctx.nearby_charging_enemies == 0 {
                        28.0
                    } else {
                        10.0 // Never walk 0-item VIP ahead into unactivated WAIT garrisons during Phase A sweep!
                    }
                } else if is_band || is_supply {
                    if my_dist > 4 { 48.0 } else { 14.0 }
                } else if all_non_sb_hold && ctx.avg_squad_hp_ratio >= 0.70 {
                    95.0
                } else if zero_items && ctx.nearby_charging_enemies >= 2 && !ctx.pace_tight {
                    if hp_ratio >= 0.72 { 44.0 } else { 12.0 }
                } else if zero_items && !ctx.pace_tight {
                    44.0
                } else {
                    48.0
                }
            } else {
                let vip_sb_safe = !vip
                    || alive_enemies.iter().all(|&es| {
                        let eu = &sim.units[es as usize];
                        let eo = sim.officer_of(es);
                        if eo.cls == CLASS_BAND
                            || eo.cls == CLASS_SUPPLY
                            || eo.cls == 17
                            || eu.mode == ai_mode::HOLD
                            || CLASS_ATTACK_TYPE[eo.cls as usize] == 1
                        {
                            return true;
                        }
                        if es == ctx.boss_slot
                            && es != ctx.sandbag_slot
                            && manhattan(tx, ty, eu.x as usize, eu.y as usize) > 6
                        {
                            return true;
                        }
                        // Mobile non-harmless enemy: safe for VIP only if weak even at full morale!
                        let wd = physical_damage(
                            attack_power(eo, eu.morale.max(75), &st.items),
                            defence_power(o, u.morale, &st.items),
                            eo.cls,
                            o.cls,
                            sim.terrain_idx(st, tidx),
                            o.hp,
                            false,
                        ) as f32;
                        wd < (o.hp as f32) * (if is_rec { 0.45 } else { 0.34 })
                    });
                let sb_mobile_unconfused = alive_enemies.iter().any(|&es| {
                    let eu = &sim.units[es as usize];
                    let eo = sim.officer_of(es);
                    let at = CLASS_ATTACK_TYPE[eo.cls as usize];
                    eu.mode != ai_mode::HOLD
                        && (eu.flags & unit_flag::CONFUSED) == 0
                        && at == 0
                        && eo.cls != CLASS_BAND
                        && eo.cls != CLASS_SUPPLY
                        && eo.cls != 17
                        && !crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize)
                });
                let has_low_mp_dmg = castable[..castable_len].iter().any(|&t| t <= 14 && TACTIC_MP[t as usize] <= 6);
                if is_band || is_supply || has_area_tac {
                    if my_dist > 3 { 95.0 } else { 0.0 }
                } else if (has_ctrl_tac || has_low_mp_dmg) && my_dist > 1 {
                    if vip { if vip_sb_safe { 145.0 } else { 0.0 } } else { 125.0 }
                } else if sb_mobile_unconfused && my_dist <= 6 && !is_rec && ctx.all_rec_coords.is_empty() {
                    0.0 // Hold outside mobile sandbag strike reach when no recovery tile or confuser is available!
                } else if vip && hp_ratio >= 0.78 && (vip_sb_safe || is_rec) {
                    115.0
                } else if !vip && hp_ratio >= 0.65 {
                    68.0
                } else {
                    if vip && !vip_sb_safe { 0.0 } else { 12.0 }
                }
            }
        } else if is_regroup_vip {
            if vip { 0.0 } else { 95.0 }
        } else if is_choke {
            if vip || is_support { 0.0 } else { 42.0 }
        } else if is_regroup {
            0.0
        } else if is_fortress_hold {
            if vip { 135.0 } else if is_support { 95.0 } else { 125.0 } // Rally entire squad onto fortress recovery/high-DEF tiles!
        } else if is_bait {
            if is_baiter { 55.0 } else { 14.0 }
        } else if style == PolicyStyle::Assault {
            if vip {
                if vip_solo_combatant && ctx.hold_boss_cleanup {
                    110.0
                } else if vip_needs_lv && o.level < 15 && hp_ratio >= 0.76 && !lethal && ctx.nearby_charging_enemies <= 2 {
                    46.0
                } else {
                    18.0
                }
            } else if is_siege_push {
                220.0
            } else if passive_siege_breach {
                180.0
            } else if ctx.nearby_charging_enemies == 0 {
                125.0
            } else {
                58.0
            }
        } else {
            // Phalanx: on 0-item vs active or hair-trigger WAIT enemies, advance in disciplined formation instead of surging!
            let all_foes_hold = alive_enemies.iter().all(|&es| {
                let eu = &sim.units[es as usize];
                eu.mode == ai_mode::HOLD || (eu.flags & unit_flag::CONFUSED) != 0
            });
            if vip {
                if vip_solo_combatant && ctx.hold_boss_cleanup {
                    95.0
                } else if vip_needs_lv && o.level < 15 && hp_ratio >= 0.76 && !lethal && ctx.nearby_charging_enemies <= 2 {
                    42.0
                } else {
                    14.0
                }
            } else if is_boss_corridor {
                235.0
            } else if all_foes_hold && ctx.avg_squad_hp_ratio >= 0.72 {
                105.0
            } else if zero_items && ctx.nearby_charging_enemies >= 2 && !ctx.pace_tight {
                12.0
            } else if zero_items && !ctx.pace_tight {
                34.0
            } else {
                38.0
            }
        };
        let prog_mult = if needs_rec_shuttle && !is_rec && !is_escape && !is_special_win {
            0.0
        } else {
            prog_mult
        };

        // Generalized BREACHER pull-edge positioning (strictly Dijkstra — never Manhattan through castle walls!)
        let mut role_pull = 0.0f32;
        if is_breacher && !needs_rec_shuttle && !is_survive_hold && !is_special_win && my_breach_dist < 0xffff {
            if let Some(bd) = uctx.role_plan.breach_edge_dist.as_deref() {
                let nd = bd[tidx];
                if nd < 0xffff {
                    role_pull += ((my_breach_dist as i32) - (nd as i32)) as f32 * (if is_bait { 95.0 } else { 52.0 });
                }
            }
        }
        // Active duel / defection / map-unlock / instant-win adjacency approach gradient
        if !is_escape && !is_survive_hold && !is_special_vip_hold && !my_duels.is_empty() {
            let mut best_duel_pull = 0.0f32;
            for d in &my_duels {
                let eu = &sim.units[d.enemy_slot as usize];
                let d_now = manhattan(tx, ty, eu.x as usize, eu.y as usize) as i32;
                if d.ends_battle && spare_sb {
                    if d_now <= 1 {
                        pos_sc -= 12_000.0; // Never trigger instant-win duel prematurely while sparing boss/sandbag to farm!
                    }
                    continue;
                }
                if lethal && !is_nonvip_special_runner {
                    continue;
                }
                if is_special_win && !is_special_runner {
                    continue;
                }
                let long_range_ok = d.is_defect || d.is_map_unlock || (is_special_win && d.ends_battle);
                let d_prev_manh = manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) as i32;
                let bfs_delta_opt = if inp.directive.active
                    && inp.directive.win_method == 2
                    && slot == inp.directive.duel_actor_slot
                    && d.enemy_slot == inp.directive.duel_target_slot
                    && ctx.dir_duel_target_xy == Some((eu.x, eu.y))
                {
                    ctx.dir_duel_map.as_deref().and_then(|dm| {
                        let g0 = dm[u.y as usize * st.width + u.x as usize];
                        let g1 = dm[tidx];
                        if g0 < 0xffff && g1 < 0xffff { Some((g0 as i32) - (g1 as i32)) } else { None }
                    })
                } else if is_special_win && d.ends_battle {
                    uctx.goal_dist.and_then(|gm| {
                        let g0 = gm[u.y as usize * st.width + u.x as usize];
                        let g1 = gm[tidx];
                        if g0 < 0xffff && g1 < 0xffff { Some((g0 as i32) - (g1 as i32)) } else { None }
                    })
                } else {
                    None
                };
                if d_prev_manh > 1 && (long_range_ok || d_prev_manh <= 10) {
                    let mult = if is_nonvip_special_runner && d.ends_battle {
                        480.0
                    } else if is_special_win && (d.ends_battle || d.is_map_unlock) {
                        360.0
                    } else if d.is_map_unlock {
                        220.0
                    } else if d.is_defect && (alive_enemies.len() <= 3 || ctx.hold_boss_cleanup) {
                        340.0
                    } else if d.is_defect {
                        180.0
                    } else if !ctx.has_band_unit && !ctx.has_area_heal && !d.ends_battle && d.gives_duel_exp && hp_ratio >= 0.50 {
                        185.0
                    } else {
                        115.0
                    };
                    let step_delta = bfs_delta_opt.unwrap_or(d_prev_manh - d_now);
                    let pull = (step_delta.clamp(-8, 12) as f32) * mult;
                    if pull > best_duel_pull {
                        best_duel_pull = pull;
                    }
                }
            }
            role_pull += best_duel_pull;
        }

        // Per-unit & RegroupHeal / SurviveHold recovery-terrain shuttle gradient (works in ALL combat styles on 0-item!)
        let mut rec_pull = 0.0f32;
        if (is_regroup && hp_ratio < 0.80) || ((is_survive_hold || is_special_vip_hold) && (vip || hp_ratio < 0.88)) || needs_rec_shuttle {
            if let Some(rd) = uctx.rec_dist {
                let nd = rd[tidx];
                if nd < 0xffff && my_rec_dist < 0xffff {
                    let mult = if (is_survive_hold || is_special_vip_hold) && vip {
                        220.0
                    } else if needs_rec_shuttle && hp_ratio < 0.35 {
                        260.0
                    } else if needs_rec_shuttle {
                        175.0
                    } else {
                        130.0
                    };
                    rec_pull = ((my_rec_dist as i32) - (nd as i32)) as f32 * mult;
                }
            }
        }

        // Switch / multi-checkpoint Dijkstra routing (allows VIP ONLY when compute_special_assignments matched VIP's exact officer ID!)
        let mut switch_pull = 0.0f32;
        if uctx.switch_target.is_some() {
            if let Some(sd) = uctx.switch_dist {
                let nd = sd[tidx];
                if nd < 0xffff && my_sw_dist < 0xffff {
                    let sw_mult = if is_special_win {
                        680.0
                    } else if uctx.switch_is_victory {
                        360.0
                    } else {
                        480.0
                    };
                    switch_pull = ((my_sw_dist as i32) - (nd as i32)) as f32 * sw_mult;
                }
            }
        }

        // Action-tile forward consistency invariant: moving to (tx, ty) AND attacking a doorway blocker / healing
        // MUST NEVER forfeit the movement progress credit of reaching (tx, ty)!
        let act_prog_bonus = if (is_escape && can_exit)
            || (is_special_win && (is_special_runner || has_active_special_duel || (guarded_victory_sw && !vip)))
        {
            (prog as f32) * prog_mult + role_pull + switch_pull
        } else if uctx.switch_target.is_some() {
            switch_pull
        } else if is_boss_strike && !vip {
            (prog as f32) * 38.0
        } else if !is_farm && !is_regroup && !is_survive_hold && !needs_rec_shuttle && !vip {
            (prog as f32) * 18.0
        } else {
            0.0
        };

        // VIP cohesion, frontline screen & ANTI-CORNER-TRAP guard!
        let mut vip_pos_adj = 0.0f32;
        if is_escape && (vip || dedicated_nonvip_exiter) && can_exit {
            let vip_faster_than_escorts = {
                let (mut sum_mp, mut cnt) = (0u32, 0u32);
                for &os in &ctx.tracked_ours {
                    if os != slot && sim.units[os as usize].status == status::FIELD {
                        sum_mp += move_points(sim.officer_of(os), &st.items) as u32;
                        cnt += 1;
                    }
                }
                cnt > 0 && (my_mp_u16 as u32) * cnt > sum_mp
            };
            let f_here = if tidx < ctx.frontage.len() { ctx.frontage[tidx] } else { 4 };
            let is_bridge_choke = f_here <= 2 && sim.terrain_idx(st, tidx) == TERRAIN_BRIDGE;
            let guarded_bridge_ahead = is_bridge_choke
                && ctx.escape_map.as_ref().map_or(false, |emap| {
                    let my_ed = emap[tidx];
                    alive_enemies.iter().any(|&es| {
                        let eu = &sim.units[es as usize];
                        let e_ed = emap[eu.y as usize * st.width + eu.x as usize];
                        e_ed < my_ed && manhattan(tx, ty, eu.x as usize, eu.y as usize) <= 10
                    })
                });
            let vip_plugs_choke_enemy = f_here <= 2
                && !vip_esc_near_exit
                && ctx.tracked_ours.len() >= 2
                && ctx.escape_map.as_ref().map_or(false, |emap| {
                    let my_ed = emap[tidx];
                    alive_enemies.iter().any(|&es| {
                        let eu = &sim.units[es as usize];
                        let eidx = eu.y as usize * st.width + eu.x as usize;
                        let foe_f = if eidx < ctx.frontage.len() { ctx.frontage[eidx] } else { 4 };
                        foe_f <= 2 && emap[eidx] < my_ed && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                    })
                });
            let cur_tidx = u.y as usize * st.width + u.x as usize;
            let cur_f = if cur_tidx < ctx.frontage.len() { ctx.frontage[cur_tidx] } else { 4 };
            let cur_plugs_choke_enemy = cur_f <= 2
                && !vip_esc_near_exit
                && ctx.tracked_ours.len() >= 2
                && ctx.escape_map.as_ref().map_or(false, |emap| {
                    let my_ed = emap[cur_tidx];
                    alive_enemies.iter().any(|&es| {
                        let eu = &sim.units[es as usize];
                        let eidx = eu.y as usize * st.width + eu.x as usize;
                        let foe_f = if eidx < ctx.frontage.len() { ctx.frontage[eidx] } else { 4 };
                        foe_f <= 2 && emap[eidx] < my_ed && manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) == 1
                    })
                });
            if vip_plugs_choke_enemy {
                vip_pos_adj -= 5_500.0; // Never stand as the sole melee cork blocking escorts from a 1-tile corridor enemy!
            }
            if zero_items
                && !dedicated_nonvip_exiter
                && !vip_esc_near_exit
                && !vip_faster_than_escorts
                && ((!uctx.direct_sprint && attackers > 0) || guarded_bridge_ahead)
            {
                if let Some(gd) = uctx.goal_dist {
                    if uctx.vip_front_dist < 0xffff && gd[tidx] < uctx.vip_front_dist && ctx.tracked_ours.len() >= 3 {
                        vip_pos_adj -= if guarded_bridge_ahead { 4_800.0 } else { 2_800.0 }; // Let vanguard cross a guarded 1-tile bridge first!
                    }
                }
            }
            // Anti-dead-end reversal: never let a healthy escaping runner/VIP turn BACKWARD into pursuing waves!
            if prog < 0 && !lethal && !cur_plugs_choke_enemy {
                vip_pos_adj -= ((-prog) as f32) * if uctx.direct_sprint { 520.0 } else { 320.0 };
            }
        }
        if (is_escape && vip && !can_exit) || ((is_survive_hold || is_special_vip_hold) && vip) {
            // Non-exiter VIP in ESCAPE, SurviveHold, or SpecialWin (non-VIP runners): strictly evade & shelter!
            if attackers == 0 {
                vip_pos_adj += if is_survive_hold || is_special_vip_hold { 1_900.0 } else { 1_500.0 };
            } else {
                vip_pos_adj -= eff_dmg * 2.4 + (attackers as f32) * 850.0;
            }
            let mut min_ed = 99usize;
            for &es in &alive_enemies {
                let eu = &sim.units[es as usize];
                let d = manhattan(tx, ty, eu.x as usize, eu.y as usize);
                if d < min_ed {
                    min_ed = d;
                }
            }
            if min_ed < 99 {
                vip_pos_adj += (min_ed.min(12) as f32) * (if is_survive_hold || is_special_vip_hold { 115.0 } else { 85.0 });
            }
            if is_rec {
                vip_pos_adj += if is_survive_hold || is_special_vip_hold { 950.0 } else { 550.0 };
            }
            if is_survive_hold || is_special_vip_hold {
                vip_pos_adj += (t_def as f32) * 28.0;
            }
            if is_escape && !can_exit {
                // Anti-corner-trap + stay near escort bodyguards when another officer holds the exit!
                let mut exits = 0u8;
                for dir in 0..4usize {
                    if let Some((nx, ny)) = neighbour(st, tx, ty, dir) {
                        if move_cost(my_mt, sim.terrain_at(st, nx, ny)) < 100 {
                            let occ = sim.unit_at(st, nx, ny);
                            if occ == NONE || side_of(occ) {
                                exits += 1;
                            }
                        }
                    }
                }
                let on_edge = tx == 0 || ty == 0 || tx + 1 >= st.width || ty + 1 >= st.height;
                if exits <= 1 {
                    vip_pos_adj -= 1_600.0;
                } else if on_edge && exits <= 2 {
                    vip_pos_adj -= 720.0;
                }
                if attackers == 0 {
                    if let Some((cx, cy)) = uctx.escort_center {
                        let d_prev = manhattan(u.x as usize, u.y as usize, cx, cy) as i32;
                        let d_now = manhattan(tx, ty, cx, cy) as i32;
                        if d_now > 3 {
                            vip_pos_adj += ((d_prev - d_now) as f32) * 110.0;
                        }
                    }
                }
            }
        } else if (is_survive_hold || special_bodyguard) && !vip {
            // SurviveHold / SpecialWin bodyguards: hold tight defensive shell around VIP / escort NPC on high-DEF terrain!
            if let Some((vx, vy)) = uctx.vip_pos {
                let d_vip = manhattan(tx, ty, vx, vy) as i32;
                if d_vip <= 3 {
                    vip_pos_adj += if special_bodyguard { 460.0 } else { 360.0 };
                } else {
                    vip_pos_adj -= ((d_vip - 3) as f32) * 210.0;
                }
            }
            vip_pos_adj += (t_def as f32) * 20.0;
            if is_rec {
                vip_pos_adj += 450.0;
            }
        } else if is_exit_hold_farm && can_exit {
            if let Some(gd) = uctx.goal_dist {
                let d_exit = gd[tidx];
                let max_pocket_d = my_mp_u16.max(2);
                if in_dmg == 0 && attackers == 0 && d_exit >= 1 && d_exit <= max_pocket_d {
                    vip_pos_adj += 3_400.0 - (d_exit as f32) * 140.0;
                } else if d_exit > max_pocket_d && d_exit < 0xffff {
                    vip_pos_adj -= 2_600.0 + ((d_exit - max_pocket_d) as f32) * 260.0;
                    if in_dmg > 0 || attackers > 0 {
                        vip_pos_adj -= 2_400.0;
                    }
                } else if in_dmg > 0 || attackers > 0 {
                    vip_pos_adj -= 2_400.0;
                }
            }
            vip_pos_adj += (t_def as f32) * 18.0 + if is_rec { 500.0 } else { 0.0 };
        } else if vip
            && !is_escape
            && !(is_special_win && has_active_special_duel)
            && uctx.switch_target.is_none()
            && !zero_enemy_ambush
            && !is_farm
            && !(has_active_defect && alive_enemies.len() <= 2)
            && !(vip_solo_combatant && (is_boss_strike || ctx.hold_boss_cleanup))
        {
            if let Some((cx, cy)) = uctx.escort_center {
                let d_prev = manhattan(u.x as usize, u.y as usize, cx, cy) as i32;
                let d_now = manhattan(tx, ty, cx, cy) as i32;
                let max_d = d_prev.max(d_now);
                let tight_escort = vip_needs_lv && hp_ratio >= 0.80 && ctx.tracked_ours.len() <= 8;
                let pull_w = if max_d > 5 {
                    210.0
                } else if tight_escort && max_d > 3 {
                    165.0
                } else {
                    48.0
                };
                vip_pos_adj += ((d_prev - d_now) as f32) * pull_w;
                if d_now > 5 && d_now > d_prev {
                    vip_pos_adj -= ((d_now - 5) as f32) * 240.0;
                }
            }
            let solo_confused_closeout = alive_enemies.len() == 1
                && !lethal
                && (((sim.units[alive_enemies[0] as usize].flags & unit_flag::CONFUSED) != 0) || ctx.rem_turns <= 3);
            if !solo_confused_closeout {
                if let Some(gd) = uctx.goal_dist {
                    if uctx.vip_front_dist < 999
                        && gd[tidx] < uctx.vip_front_dist
                        && (in_dmg > 0 || ctx.tracked_ours.len() >= 4 || hp_ratio < 0.78)
                    {
                        vip_pos_adj -= 820.0;
                    }
                }
                // Anti-corner-trap: penalize boxing VIP onto map edge/dead-end with <=2 exits when enemies are nearby!
                if ctx.nearby_enemies > 0 {
                    let mut exits = 0u8;
                    for dir in 0..4usize {
                        if let Some((nx, ny)) = neighbour(st, tx, ty, dir) {
                            if move_cost(my_mt, sim.terrain_at(st, nx, ny)) < 100 {
                                let occ = sim.unit_at(st, nx, ny);
                                if occ == NONE || side_of(occ) {
                                    exits += 1;
                                }
                            }
                        }
                    }
                    let on_edge = tx == 0 || ty == 0 || tx + 1 >= st.width || ty + 1 >= st.height;
                    if exits <= 1 {
                        vip_pos_adj -= 1_600.0;
                    } else if on_edge && exits <= 2 {
                        vip_pos_adj -= 720.0;
                    }
                }
            }
        }

        // Escort ZOC-Intercept Screening in ESCAPE & VIP-SpecialWin & COMBAT mode + VIP Healer/Rescuer pull!
        let mut rescue_pull = 0.0f32;
        if (is_escape || vip_is_special_runner || special_bodyguard) && !vip && !dedicated_nonvip_exiter {
            let is_healer_escort = is_band || is_supply;
            // In ESCAPE: NEVER pull pure supports or already-ahead vanguard escorts BACKWARD toward rear pursuers!
            // Exception: when VIP is NOT the exiter (dedicated messenger exit map), all non-exiter escorts screen VIP!
            let my_raw_esc_d = ctx.escape_map.as_ref().map_or(0xffff, |em| em[u.y as usize * st.width + u.x as usize]);
            let vip_raw_esc_d = uctx.vip_pos.map_or(0xffff, |(vx, vy)| {
                ctx.escape_map.as_ref().map_or(0xffff, |em| em[vy * st.width + vx])
            });
            let ahead_of_vip = is_escape && !vip_is_nonexiter && my_raw_esc_d < vip_raw_esc_d;
            let allow_rear_intercept = !is_escape || vip_is_nonexiter || (!is_healer_escort && (is_esc_rearguard || !ahead_of_vip));
            if is_zoc_intercept && allow_rear_intercept {
                rescue_pull += if is_esc_rearguard { 3_400.0 } else { 2_400.0 };
            } else if allow_rear_intercept {
                if let Some((px, py)) = vip_nearest_pursuer {
                    let d_prev = manhattan(u.x as usize, u.y as usize, px, py) as i32;
                    let d_now = manhattan(tx, ty, px, py) as i32;
                    let p_dist_vip = uctx.vip_pos.map_or(99usize, |(vx, vy)| manhattan(vx, vy, px, py));
                    let p_raw_esc_d = ctx.escape_map.as_ref().map_or(0xffff, |em| em[py * st.width + px]);
                    let p_ahead_vip = is_escape && p_raw_esc_d < vip_raw_esc_d;
                    let close_enough = if vip_is_nonexiter {
                        p_dist_vip <= 11
                    } else if is_esc_rearguard {
                        p_dist_vip <= 8
                    } else if !p_ahead_vip {
                        p_dist_vip <= 5
                    } else {
                        p_dist_vip <= 8
                    };
                    if close_enough && d_now == 1 {
                        rescue_pull += if is_esc_rearguard { 2_600.0 } else { 1_750.0 };
                    } else if close_enough && d_prev <= 15 {
                        rescue_pull += ((d_prev - d_now) as f32) * (if is_esc_rearguard { 310.0 } else if d_prev <= 8 { 210.0 } else { 140.0 });
                    }
                } else if (vip_is_special_runner || special_bodyguard) && !uctx.vip_threateners.is_empty() {
                    let t_es = uctx.vip_threateners[0];
                    let tu = &sim.units[t_es as usize];
                    let d_prev = manhattan(u.x as usize, u.y as usize, tu.x as usize, tu.y as usize) as i32;
                    let d_now = manhattan(tx, ty, tu.x as usize, tu.y as usize) as i32;
                    if d_now == 1 {
                        rescue_pull += 1_650.0;
                    } else if d_prev <= 12 && d_prev > d_now {
                        rescue_pull += ((d_prev - d_now) as f32) * 185.0;
                    }
                }
            }
            if is_escape && !can_exit && rescue_pull == 0.0 {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let is_behind_vip = vip_is_nonexiter || vip_raw_esc_d == 0xffff || my_raw_esc_d > vip_raw_esc_d.saturating_add(1);
                    if is_healer_escort || is_behind_vip || !uctx.vip_threateners.is_empty() {
                        let d_prev = manhattan(u.x as usize, u.y as usize, vx, vy) as i32;
                        let d_now = manhattan(tx, ty, vx, vy) as i32;
                        let target_d = if is_healer_escort || vip_is_nonexiter { 2 } else { 4 };
                        if d_prev > target_d && d_now < d_prev {
                            rescue_pull += ((d_prev - d_now) as f32) * if is_healer_escort || vip_is_nonexiter { 240.0 } else { 150.0 };
                        }
                    }
                }
            }
            if has_hp_heal_cap && (uctx.vip_hp_ratio < 0.85 || (ctx.leader_slot != NONE && uctx.role_plan.is_in_danger(ctx.leader_slot, sim.officer_of(ctx.leader_slot).hp, true))) {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let d_prev = manhattan(u.x as usize, u.y as usize, vx, vy) as i32;
                    let d_now = manhattan(tx, ty, vx, vy) as i32;
                    if d_prev <= 10 && d_now >= 1 {
                        rescue_pull += ((d_prev - d_now) as f32) * 280.0;
                    }
                }
            }
        } else if !vip && !is_escape && !is_farm {
            if !is_band && !is_supply && !uctx.vip_threateners.is_empty() {
                let t_es = uctx.vip_threateners[0];
                let tu = &sim.units[t_es as usize];
                let d_prev = manhattan(u.x as usize, u.y as usize, tu.x as usize, tu.y as usize) as i32;
                let d_now = manhattan(tx, ty, tu.x as usize, tu.y as usize) as i32;
                if d_prev <= 10 && d_prev > d_now {
                    rescue_pull += ((d_prev - d_now) as f32) * 145.0;
                }
            }
            if has_hp_heal_cap && (uctx.vip_hp_ratio < 0.72 || (ctx.leader_slot != NONE && uctx.role_plan.is_in_danger(ctx.leader_slot, sim.officer_of(ctx.leader_slot).hp, true))) {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let d_prev = manhattan(u.x as usize, u.y as usize, vx, vy) as i32;
                    let d_now = manhattan(tx, ty, vx, vy) as i32;
                    if d_prev <= 8 && d_now >= 1 {
                        rescue_pull += ((d_prev - d_now) as f32) * 195.0;
                    }
                }
            }
        }

        // Common movement score on ONE apples-to-apples scale!
        let mut dir_move_adj = 0.0f32;
        let dir_closeout = inp.directive.is_closeout(live_turn_1);
        if inp.directive.active {
            let dir = &inp.directive;
            if !dir_closeout && dir.phase == 1 && dir.sandbag_rec_x != NONE && dir.sandbag_rec_y != NONE {
                if tx == dir.sandbag_rec_x as usize && ty == dir.sandbag_rec_y as usize {
                    dir_move_adj -= 850.0; // Keep sandbag recovery tile open during HERD_SANDBAG!
                }
            }
            if dir_closeout
                && dir.win_method == 2
                && slot == dir.duel_actor_slot
                && dir.duel_target_slot != NONE
                && (dir.duel_target_slot as usize) < UNIT_SLOTS
                && sim.units[dir.duel_target_slot as usize].status == status::FIELD
            {
                let tu = &sim.units[dir.duel_target_slot as usize];
                let bfs_opt = if ctx.dir_duel_target_xy == Some((tu.x, tu.y)) {
                    ctx.dir_duel_map.as_deref()
                } else if is_special_win {
                    uctx.goal_dist
                } else {
                    None
                };
                let delta = if let Some(gm) = bfs_opt {
                    let g0 = gm[u.y as usize * st.width + u.x as usize];
                    let g1 = gm[tidx];
                    if g0 < 0xffff && g1 < 0xffff {
                        (g0 as i32) - (g1 as i32)
                    } else {
                        (manhattan(u.x as usize, u.y as usize, tu.x as usize, tu.y as usize) as i32)
                            - (manhattan(tx, ty, tu.x as usize, tu.y as usize) as i32)
                    }
                } else {
                    (manhattan(u.x as usize, u.y as usize, tu.x as usize, tu.y as usize) as i32)
                        - (manhattan(tx, ty, tu.x as usize, tu.y as usize) as i32)
                };
                dir_move_adj += (delta.clamp(-6, 12) as f32) * 420.0;
            } else if !dir_closeout
                && uctx.sim_turn_offset <= 2
                && dir.phase == 0
                && dir.advance_anchor_x != NONE
                && dir.advance_anchor_y != NONE
            {
                let d0 = manhattan(u.x as usize, u.y as usize, dir.advance_anchor_x as usize, dir.advance_anchor_y as usize) as i32;
                let d1 = manhattan(tx, ty, dir.advance_anchor_x as usize, dir.advance_anchor_y as usize) as i32;
                dir_move_adj += ((d0 - d1).clamp(-4, 6) as f32) * 65.0;
            }
        }
        let move_sc = pos_sc + (prog as f32) * prog_mult + role_pull + rec_pull + switch_pull + vip_pos_adj + rescue_pull + dir_move_adj;

        // --- Category 0: SPECIAL OBJECTIVES (Exit, Duel/Defection, Switch, Treasure) ---
        if can_exit && ctx.escape_cells[tidx] && !suppress_exit_tile {
            let ex_sc = if hold_exit_soft { -16_000.0 } else { 50_000.0 };
            offer(ScoredAction {
                action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                score: ex_sc,
                cat_score: ex_sc,
                expected_exp: 0,
                kills: false,
                category: 0,
            });
        }
        // Hard tile-level guard: NEVER step onto a tile adjacent to a suppressed ending duel (even via Wait/Attack!),
        // otherwise Category 5/6/7 movement accidentally triggers the ending duel and throws away +50 exit bonus or farming!
        let triggers_suppressed_duel = my_duels.iter().any(|d| {
            let eu = &sim.units[d.enemy_slot as usize];
            if manhattan(tx, ty, eu.x as usize, eu.y as usize) != 1 {
                return false;
            }
            let vip_live_threatened = ctx.leader_slot != NONE
                && sim.units[ctx.leader_slot as usize].status == status::FIELD
                && {
                    let vu = &sim.units[ctx.leader_slot as usize];
                    let vo = sim.officer_of(ctx.leader_slot);
                    if (vo.hp as f32) / (max_hp(vo).max(1) as f32) >= 0.45 {
                        false
                    } else {
                        let eo = sim.officer_of(d.enemy_slot);
                        let emp = if eu.mode == ai_mode::HOLD { 0 } else { move_points(eo, &st.items) as usize };
                        let erng = if CLASS_RANGE[eo.cls as usize] >= 2 { 2 } else { 1 };
                        manhattan(vu.x as usize, vu.y as usize, eu.x as usize, eu.y as usize) <= emp + erng
                    }
                };
            let defer_exit_duel = d.ends_battle
                && !is_boss_strike
                && !is_special_win
                && inp.exit_bonus_exp > inp.combat_bonus_exp
                && ctx.escape_reachable
                && !inp.escape_coords.is_empty()
                && live_rem_turns > 3
                && !vip_live_threatened;
            let defer_dir_duel = inp.directive.forbid_early_end()
                && !dir_closeout
                && !is_boss_strike
                && !is_escape
                && !is_special_win
                && d.ends_battle
                && !vip_live_threatened
                && live_rem_turns > 3
                && !(ctx.boss_actively_charging && inp.directive.win_method != 1);
            defer_exit_duel || defer_dir_duel || (spare_sb && (d.ends_battle || (d.is_defect && alive_enemies.len() <= 2)))
        });
        if triggers_suppressed_duel && tiles.len() > 1 {
            continue;
        }
        for d in &my_duels {
            let eu = &sim.units[d.enemy_slot as usize];
            if manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1 {
                // Stepping adjacent to an ends_battle duel wins IMMEDIATELY before enemy phase (ignore post-turn threat!)
                let duel_sc = if d.ends_battle {
                    48_000.0
                } else {
                    pos_sc + if d.is_defect { 14_000.0 } else if d.is_map_unlock { 13_500.0 } else { 8_500.0 }
                };
                offer(ScoredAction {
                    action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                    score: duel_sc,
                    cat_score: duel_sc,
                    expected_exp: if d.gives_duel_exp { 100 } else { 0 },
                    kills: true,
                    category: 0,
                });
            }
        }
        if let Some((swx, swy)) = uctx.switch_target {
            if swx == tx && swy == ty && (!lethal || uctx.switch_is_victory) {
                let sw_sc = pos_sc + if uctx.switch_is_victory { 32_000.0 } else { 14_500.0 };
                offer(ScoredAction {
                    action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                    score: sw_sc,
                    cat_score: sw_sc,
                    expected_exp: 0,
                    kills: false,
                    category: 0,
                });
            }
        }
        if let Some(tr) = my_treasure {
            if tr.x as usize == tx && tr.y as usize == ty && !lethal && !is_escape && !ctx.pace_tight {
                let tr_sc = pos_sc + if ctx.total_team_hp_items > 0 { 3_400.0 } else { 1_600.0 };
                offer(ScoredAction {
                    action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                    score: tr_sc,
                    cat_score: tr_sc,
                    expected_exp: 0,
                    kills: false,
                    category: 0,
                });
            }
        }

        // --- Categories 5, 6, 7: MOVEMENT (Advance / Safe / Stay) ---
        let is_stay = tx == u.x as usize && ty == u.y as usize;
        if is_stay {
            let stay_sc = move_sc + if !is_escape && is_rec && hp_ratio < 0.85 { 240.0 } else { -35.0 };
            offer(ScoredAction {
                action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                score: stay_sc,
                cat_score: stay_sc,
                expected_exp: 0,
                kills: false,
                category: 7,
            });
        } else {
            // Category 5: best style-aligned advance/objective tile
            offer(ScoredAction {
                action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                score: move_sc,
                cat_score: move_sc,
                expected_exp: 0,
                kills: false,
                category: 5,
            });
            // Category 6: safest retreat / high-defense tile (cat_score picks safest; score stays apples-to-apples!)
            let safe_cat = pos_sc
                + (if attackers == 0 { 1_200.0 } else { -(eff_dmg * 1.6) })
                + t_def * 10.0
                + (if is_rec { 550.0 } else { 0.0 })
                + vip_pos_adj;
            offer(ScoredAction {
                action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                score: move_sc,
                cat_score: safe_cat,
                expected_exp: 0,
                kills: false,
                category: 6,
            });
        }

        // --- Categories 1 & 2: PHYSICAL ATTACKS ---
        if atk_range != NONE && !is_band && !is_supply && !is_tactic_burn {
            let n_foes = units_in_range_into(st, sim, slot, atk_range, tx, ty, false, None, &mut range_buf);
            for fi in 0..n_foes {
                let es = range_buf[fi];
                let eu = &sim.units[es as usize];
                let eo = sim.officer_of(es);
                let dmg = physical_damage(
                    atk,
                    defence_power(eo, eu.morale, &st.items),
                    o.cls,
                    eo.cls,
                    sim.terrain_at(st, eu.x as usize, eu.y as usize),
                    eo.hp,
                    false,
                );
                let kills = dmg >= eo.hp;
                let protected_sb = spare_sb && crate::planner::farm::should_protect_sandbag_now(inp, sim, ctx, es, eff_sb);
                let crit_dmg = (dmg as u32) * 3 / 2;
                let m_loss = morale_loss(1, dmg, eo.hp, eo.level, eu.morale);
                let protected_defect = ctx.rem_turns > 1
                    && inp.duels.iter().any(|d| {
                        (d.is_defect || d.is_map_unlock || (is_special_win && d.ends_battle && ctx.rem_turns > 3))
                            && d.enemy_slot == es
                            && sim.units[d.ally_slot as usize].status == status::FIELD
                    });
                if protected_defect
                    && (!spare_sb || kills || crit_dmg >= eo.hp as u32 || eo.hp.saturating_sub(dmg) < 240)
                {
                    continue;
                }
                let duel_kill_protected = ctx.rem_turns >= 4
                    && !is_boss_strike
                    && !is_escape
                    && !ctx.pace_tight
                    && alive_enemies.len() <= 3
                    && ctx.nearby_charging_enemies <= 2
                    && uctx.vip_hp_ratio >= 0.72
                    && (kills || crit_dmg >= eo.hp as u32)
                    && inp.duels.iter().any(|d| {
                        if !d.gives_duel_exp || d.enemy_slot != es || d.ally_slot == slot {
                            return false;
                        }
                        if d.ends_battle && inp.exit_bonus_exp > inp.combat_bonus_exp {
                            return false;
                        }
                        let du = &sim.units[d.ally_slot as usize];
                        if du.status != status::FIELD {
                            return false;
                        }
                        let doff = sim.officer_of(d.ally_slot);
                        let d_hp_ok = (doff.hp as u32) * 100 >= (max_hp(doff).max(1) as u32) * 45;
                        let max_d = if d.ends_battle && alive_enemies.len() <= 2 { 8 } else { 5 };
                        d_hp_ok && manhattan(du.x as usize, du.y as usize, eu.x as usize, eu.y as usize) <= max_d
                    });
                if duel_kill_protected {
                    continue;
                }
                let free_duel_here = my_duels.iter().any(|d| {
                    d.enemy_slot == es
                        && !d.is_defect
                        && !d.ends_battle
                        && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                });
                if free_duel_here && !kills {
                    continue; // Use free 0-damage Wait duel on (tx, ty) instead of taking melee counterattack first!
                }
                let foe_on_rec_pre = crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
                let early_rec_farm = is_farm
                    && !ctx.has_band_unit
                    && !ctx.has_area_heal
                    && !ctx.has_heal_tactic
                    && !ctx.all_rec_coords.is_empty();
                let sb_hp_floor = if is_farm
                    && !foe_on_rec_pre
                    && ctx.rem_turns > ctx.finish_buffer + 4
                    && (ctx.has_band_unit || ctx.has_area_heal || ctx.has_heal_tactic)
                {
                    (((max_hp(eo) as f32) * 0.52) as u16).max(180)
                } else if early_rec_farm {
                    115
                } else {
                    180
                };
                let boss_blocking_sole_exit = inp.escape_coords.len() == 1
                    && eu.x == inp.escape_coords[0].0
                    && eu.y == inp.escape_coords[0].1;
                let boss_threatens_crit_vip = uctx.vip_hp_ratio < 0.45 && uctx.vip_threateners.contains(&es);
                let spare_boss_for_exit = !is_boss_strike
                    && inp.exit_bonus_exp > inp.combat_bonus_exp
                    && ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && !inp.rout_victory_only
                    && es == ctx.boss_slot
                    && !boss_blocking_sole_exit
                    && !boss_threatens_crit_vip
                    && live_rem_turns > 3;
                let eff_floor = if spare_boss_for_exit {
                    let boss_exit_min = ((((max_hp(eo) as u32) * 35) / 100).max(280)) as u16;
                    sb_hp_floor.max(npc_boss_exit_floor).max(boss_exit_min)
                } else {
                    sb_hp_floor
                };
                let live_ours_cnt = ctx
                    .tracked_ours
                    .iter()
                    .filter(|&&os| sim.units[os as usize].status == status::FIELD)
                    .count();
                let dir_keep_alive = inp.directive.active
                    && !dir_closeout
                    && !is_boss_strike
                    && !is_escape
                    && inp.directive.is_keep_alive(es)
                    && !(ctx.boss_actively_charging
                        && es == ctx.boss_slot
                        && (inp.directive.win_method != 1 || uctx.vip_hp_ratio < 0.60 || live_ours_cnt <= 2))
                    && !boss_blocking_sole_exit
                    && !boss_threatens_crit_vip
                    && live_rem_turns > 3;
                if dir_keep_alive
                    && (kills
                        || crit_dmg >= eo.hp as u32
                        || (inp.directive.forbid_early_end() && es == ctx.boss_slot && eo.hp.saturating_sub(dmg) < 140))
                {
                    continue;
                }
                if (protected_sb || spare_boss_for_exit)
                    && (kills
                        || crit_dmg >= eo.hp as u32
                        || eo.hp.saturating_sub(dmg) < eff_floor
                        || ((eu.flags & unit_flag::CONFUSED) != 0 && eu.morale <= m_loss.saturating_add(5)))
                {
                    continue;
                }
                let free_esc_poke = !lethal
                    && attackers == 0
                    && prog >= 2
                    && !ctx.escape_cells[tidx]
                    && ctx.rem_turns > ctx.escape_turns_needed + 3
                    && ((eu.flags & unit_flag::CONFUSED) != 0
                        || CLASS_ATTACK_TYPE[eo.cls as usize] != 0
                        || !matches!(CLASS_ATTACK_TYPE[o.cls as usize], 0 | 2 | 5));
                if is_escape
                    && (vip || can_exit)
                    && !free_esc_poke
                    && (!kills || (prog < 2 && manhattan(eu.x as usize, eu.y as usize, u.x as usize, u.y as usize) > 2))
                {
                    continue;
                }
                let runner_ends_battle = is_special_win
                    && is_special_runner
                    && uctx.switch_target.is_none()
                    && my_duels.iter().any(|d| d.ends_battle);
                let runner_min_prog = if is_nonvip_special_runner && runner_ends_battle {
                    (max_any_prog - 1).max(2)
                } else if runner_ends_battle {
                    (max_safe_prog - 1).max(2)
                } else {
                    2
                };
                if is_special_win
                    && is_special_runner
                    && uctx.switch_target.is_none()
                    && !kills
                    && prog < runner_min_prog
                    && !my_duels.iter().any(|d| d.enemy_slot == es)
                {
                    continue;
                }
                let allow_boss_cork = inp.exit_bonus_exp <= inp.combat_bonus_exp || ctx.rem_turns <= ctx.finish_buffer + 8;
                let foe_boss_dist = uctx.goal_dist.map_or(0xffff, |gm| gm[eu.y as usize * st.width + eu.x as usize]);
                let blocks_boss_corridor = allow_boss_cork && (max_any_prog <= 1 || foe_boss_dist <= my_dist);
                if (is_boss_strike || is_boss_corridor)
                    && !blocks_boss_corridor
                    && !inp.rout_victory_only
                    && ctx.boss_slot != NONE
                    && es != ctx.boss_slot
                    && my_dist < 0xffff
                    && (((is_boss_direct || (is_boss_corridor && my_dist > 5)) && !vip && !kills && my_dist > 3 && prog <= 0)
                        || (is_boss_strike
                            && ctx.rem_turns <= ctx.finish_buffer + 8
                            && ((ctx.rem_turns <= 5 && prog <= 0) || (!vip && my_dist > 3 && !kills && prog <= 0))))
                {
                    continue;
                }
                let vip_final_closeout = vip
                    && !is_farm
                    && !lethal
                    && ((alive_enemies.len() == 1 && ctx.rem_turns <= 10)
                        || (!inp.rout_victory_only && es == ctx.boss_slot && ctx.rem_turns <= 8));
                let vip_safe_early_poke = vip
                    && o.level < 15
                    && !lethal
                    && hp_ratio >= 0.70
                    && (is_rec
                        || CLASS_ATTACK_TYPE[eo.cls as usize] != 0
                        || (attackers <= 1 && (o.hp as f32) - eff_dmg >= (mh as f32) * 0.40));
                if vip
                    && !kills
                    && !is_farm
                    && !vip_solo_combatant
                    && !vip_final_closeout
                    && !vip_safe_early_poke
                    && (lethal || (zero_items && attackers >= 1 && (o.hp as f32) - eff_dmg < (mh as f32) * 0.55))
                {
                    continue;
                }

                let mut counter_pen = 0.0f32;
                let my_at = CLASS_ATTACK_TYPE[o.cls as usize];
                let can_be_countered = my_at == 0 || my_at == 2 || my_at == 5;
                let sb_can_retaliate = (eu.flags & unit_flag::CONFUSED) == 0
                    && (attackers > 0 || (can_be_countered && CLASS_ATTACK_TYPE[eo.cls as usize] == 0));
                let is_sb_duel_partner = protected_sb
                    && inp.duels.iter().any(|d| d.ends_battle && d.ally_slot == slot && d.enemy_slot == es);
                let mut raw_counter = 0.0f32;
                if !kills && can_be_countered && CLASS_ATTACK_TYPE[eo.cls as usize] == 0 && (eu.flags & unit_flag::CONFUSED) == 0 {
                    raw_counter = physical_damage(
                        attack_power(eo, eu.morale, &st.items),
                        defence_power(o, u.morale, &st.items),
                        eo.cls,
                        o.cls,
                        sim.terrain_idx(st, tidx),
                        o.hp,
                        true,
                    ) as f32;
                }
                if protected_sb && sb_can_retaliate {
                    let total_take = raw_counter + eff_dmg;
                    let weak_mobile_sb = farm_phase_b && total_take < (o.hp as f32) * 0.48;
                    let rec_shuttle_poke = (alive_enemies.len() == 1 || farm_phase_b)
                        && (eu.mode == ai_mode::HOLD || is_rec || foe_on_rec_pre || weak_mobile_sb)
                        && !ctx.all_rec_coords.is_empty()
                        && hp_ratio >= (if is_rec { 0.68 } else if vip || is_sb_duel_partner { 0.80 } else { 0.74 });
                    let farm_hp_min = if is_rec { 0.65 } else if vip || is_sb_duel_partner { 0.78 } else { 0.68 };
                    let post_hp_floor = if rec_shuttle_poke {
                        if vip || is_sb_duel_partner { 0.28 } else { 0.18 }
                    } else if vip || is_sb_duel_partner {
                        0.62
                    } else {
                        0.48
                    };
                    let max_take_r = if rec_shuttle_poke {
                        if vip || is_sb_duel_partner { 0.72 } else { 0.82 }
                    } else if vip || is_sb_duel_partner {
                        0.36
                    } else {
                        0.46
                    };
                    if hp_ratio < farm_hp_min
                        || total_take >= (o.hp as f32) * max_take_r
                        || (o.hp as f32) - total_take < (mh as f32) * post_hp_floor
                    {
                        continue;
                    }
                }
                let is_on_exit_tile = ctx.escape_reachable
                    && !inp.escape_coords.is_empty()
                    && inp.escape_coords.iter().any(|&(ex, ey)| eu.x == ex && eu.y == ey);
                let vip_close_to_exit_cork = is_on_exit_tile
                    && !vip
                    && !can_exit
                    && !protected_sb
                    && !is_farm
                    && !is_survive_hold
                    && uctx.vip_pos.map_or(false, |(vx, vy)| {
                        ctx.escape_map.as_ref().map_or(false, |em| em[vy * st.width + vx] <= 10)
                            || manhattan(vx, vy, eu.x as usize, eu.y as usize) <= 6
                    });
                let vip_close_to_exit_cork_break = vip_close_to_exit_cork && (kills || (dmg as u32) * 3 >= (eo.hp as u32));
                if raw_counter > 0.0 {
                    let raw_c = raw_counter;
                    if !vip_close_to_exit_cork_break && raw_c >= (o.hp as f32) * (if vip { 0.65 } else { 0.92 }) {
                        continue;
                    }
                    let weak_mobile_sb = farm_phase_b && (raw_c + eff_dmg) < (o.hp as f32) * 0.48;
                    let rec_shuttle_poke = (alive_enemies.len() == 1 || farm_phase_b)
                        && (eu.mode == ai_mode::HOLD || is_rec || foe_on_rec_pre || weak_mobile_sb)
                        && !ctx.all_rec_coords.is_empty()
                        && hp_ratio >= (if is_rec { 0.68 } else if vip || is_sb_duel_partner { 0.80 } else { 0.74 });
                    let farm_poke_cap = if rec_shuttle_poke {
                        if hp_ratio >= 0.85 && attackers == 0 {
                            if vip || is_sb_duel_partner { 0.68 } else { 0.76 }
                        } else if vip || is_sb_duel_partner {
                            0.60
                        } else {
                            0.70
                        }
                    } else if !ctx.all_rec_coords.is_empty() || ctx.has_heal_tactic || ctx.has_area_heal {
                        if vip || is_sb_duel_partner { 0.40 } else { 0.52 }
                    } else {
                        if vip || is_sb_duel_partner { 0.25 } else { 0.35 }
                    };
                    let farm_hp_min = if is_rec { 0.65 } else if vip || is_sb_duel_partner { 0.78 } else { 0.68 };
                    if zero_items && protected_sb && (raw_c >= (o.hp as f32) * farm_poke_cap || hp_ratio < farm_hp_min) {
                        continue;
                    }
                    if !vip_close_to_exit_cork_break {
                        let c_mult = if zero_items && !is_boss_strike && !ctx.hold_boss_cleanup {
                            1.05
                        } else {
                            0.65
                        };
                        counter_pen = raw_c * ((eo.force as f32) / 150.0).min(1.0) * c_mult;
                        if needs_rec_shuttle {
                            counter_pen += 1_100.0; // Wounded 0-item unit: take free ranged/kills only, never suicide into counters!
                        } else if zero_items && !is_boss_strike && !ctx.hold_boss_cleanup && raw_c >= (o.hp as f32) * 0.40 {
                            counter_pen += 420.0;
                        }
                    }
                }

                let raw_exp = combat_exp(true, o.level, eo.level, kills, es) as i32;
                let mut sc = pos_sc + vip_pos_adj + act_prog_bonus + (if is_escape && !vip { rescue_pull * 0.65 } else { 0.0 }) + (raw_exp as f32) * 24.0 * w_exp - counter_pen;
                let eo_mhp = max_hp(eo).max(1) as f32;
                let missing_r = 1.0 - (eo.hp as f32) / eo_mhp;
                let foe_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
                if !protected_sb {
                    let dt_k = defeat_trigger_kind(inp, sim, es);
                    if dt_k > 0 {
                        sc += if kills { 4_400.0 } else { 1_900.0 };
                    } else if dt_k < 0 {
                        sc -= if kills { 6_000.0 } else { 2_400.0 };
                    }
                    sc += missing_r * 1_350.0;
                    if es == uctx.focus_slot {
                        sc += if kills { 1_350.0 } else { 1_050.0 };
                        if !kills && foe_on_rec && !is_farm {
                            sc += 480.0; // Concentrate burst onto recovery-terrain fort defenders to overcome +20% regen!
                        }
                    } else if !kills && foe_on_rec && !is_farm && (dmg as f32) < eo_mhp * 0.22 && (eu.flags & unit_flag::CONFUSED) == 0 {
                        sc -= 420.0; // Avoid wasted solo pokes completely erased by +20% recovery terrain regen!
                    }
                    if inp.directive.is_focus(es) {
                        sc += if kills { 1_100.0 } else { 750.0 };
                    }
                    if !dir_closeout
                        && inp.directive.is_keep_alive(es)
                        && !(ctx.boss_actively_charging && es == ctx.boss_slot && inp.directive.win_method != 1)
                        && kills
                    {
                        sc -= 4_800.0;
                    }
                    if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == CLASS_SORCERER {
                        sc += 340.0;
                    }
                    if uctx.vip_threateners.contains(&es) && !vip {
                        sc += if kills { 1_650.0 } else { 850.0 };
                    }
                    if passive_siege_breach && !vip {
                        sc += if es == uctx.focus_slot || uctx.vip_threateners.contains(&es) {
                            1_050.0
                        } else {
                            650.0
                        };
                    }
                    if is_boss_strike
                        && allow_boss_cork
                        && !inp.rout_victory_only
                        && ctx.boss_slot != NONE
                        && es != ctx.boss_slot
                        && (max_any_prog <= 0 || foe_boss_dist < my_dist)
                    {
                        sc += if kills { 1_350.0 } else { 750.0 };
                    }
                    if vip_close_to_exit_cork {
                        sc += choke_pen + lethal_pen + if kills { 7_500.0 } else { 4_500.0 };
                        if is_escape {
                            sc += rescue_pull * 0.35;
                        }
                    } else if is_escape && !vip {
                        let is_exit_blocker = inp.escape_coords.iter().any(|&(ex, ey)| manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize) <= 3);
                        let is_ahead_cork = ctx.escape_map.as_ref().map_or(false, |emap| {
                            let raw_vip_d = uctx.vip_pos.map_or(0xffff, |(vx, vy)| emap[vy * st.width + vx]);
                            let foe_raw_d = emap[eu.y as usize * st.width + eu.x as usize];
                            raw_vip_d < 0xffff
                                && foe_raw_d < raw_vip_d
                                && uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 9)
                        });
                        let is_corridor_cork = choke_pen > 0.0
                            && ctx.escape_map.as_ref().map_or(false, |emap| {
                                let raw_vip_d = uctx.vip_pos.map_or(0xffff, |(vx, vy)| emap[vy * st.width + vx]);
                                let fidx = eu.y as usize * st.width + eu.x as usize;
                                let foe_raw_d = emap[fidx];
                                let foe_f = if fidx < ctx.frontage.len() { ctx.frontage[fidx] } else { 4 };
                                let my_raw_d = emap[ty * st.width + tx];
                                let directly_blocking_vip = uctx.vip_pos.map_or(false, |(vx, vy)| {
                                    manhattan(tx, ty, vx, vy) <= 1 && my_raw_d < raw_vip_d
                                });
                                let foe_corks_bridge = foe_f <= 2
                                    && foe_raw_d < raw_vip_d
                                    && uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 4);
                                (!directly_blocking_vip || foe_corks_bridge) && foe_raw_d < raw_vip_d && manhattan(eu.x as usize, eu.y as usize, tx, ty) <= 2
                            });
                        let near_vip_foe = uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 6);
                        if is_exit_blocker || is_ahead_cork || is_corridor_cork || near_vip_foe {
                            sc += rescue_pull * 0.35;
                        }
                        if is_corridor_cork {
                            sc += choke_pen + if kills { 2_800.0 } else { 1_200.0 };
                        }
                        if !can_exit && lethal_pen > 0.0 && (is_corridor_cork || is_exit_blocker || is_ahead_cork) {
                            sc += lethal_pen * 0.85;
                        }
                        if is_exit_blocker {
                            sc += if kills { 2_800.0 } else { 1_600.0 };
                        } else if let (Some((vx, vy)), Some(gd)) = (uctx.vip_pos, uctx.goal_dist) {
                            let vip_d = gd[vy * st.width + vx];
                            let foe_d = gd[eu.y as usize * st.width + eu.x as usize];
                            if vip_d < 0xffff && foe_d < vip_d && manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 11 {
                                sc += if kills { 2_800.0 } else { 1_550.0 };
                            }
                        }
                    } else if is_exit_hold_farm && !can_exit {
                        let near_exit = inp.escape_coords.iter().any(|&(ex, ey)| {
                            manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize) <= 4
                        });
                        let near_vip = uctx.vip_pos.map_or(false, |(vx, vy)| {
                            manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 5
                        });
                        if near_exit || near_vip {
                            sc += if kills { 1_900.0 } else { 950.0 };
                        }
                    } else if is_special_win && !vip {
                        let min_sw_d = inp
                            .treasures
                            .iter()
                            .filter(|tr| tr.is_switch)
                            .map(|tr| manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize))
                            .min()
                            .unwrap_or(99);
                        if min_sw_d == 0 {
                            sc += if kills { 4_000.0 } else { 2_400.0 };
                        } else if min_sw_d <= 2 {
                            sc += if kills { 2_150.0 } else { 1_250.0 };
                        } else if !ctx.has_victory_switches {
                            if let Some(gd) = uctx.goal_dist {
                                let foe_d = gd[eu.y as usize * st.width + eu.x as usize];
                                if foe_d < my_dist && my_dist < 0xffff {
                                    sc += if kills { 2_200.0 } else { 1_100.0 };
                                }
                            }
                        }
                    } else if !is_escape && !is_farm && !vip && ctx.all_switch_mask != 0 && !ctx.has_victory_switches {
                        let near_gate = inp.treasures.iter().any(|tr| {
                            tr.is_switch
                                && !tr.is_victory_switch
                                && !tr.map_chips.is_empty()
                                && manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize) <= 4
                        });
                        if near_gate {
                            sc += if kills { 2_100.0 } else { 1_250.0 };
                        }
                    }
                }
                if !kills && !allow_risky_breach && (style == PolicyStyle::Phalanx || is_bait || is_regroup) {
                    if attackers >= 2 && ((o.hp as f32) - eff_dmg < (mh as f32) * 0.42) {
                        sc -= 1_650.0;
                    }
                }
                if kills {
                    if is_exit_hold_farm
                        && inp.exit_bonus_exp > inp.combat_bonus_exp
                        && !inp.rout_victory_only
                        && es == ctx.boss_slot
                        && !boss_blocking_sole_exit
                        && ctx.rem_turns > 2
                    {
                        sc -= 60_000.0; // Preserve boss until exit runner claims +50 team exit at clock!
                    }
                    let (dmg_wo, _, atk_wo) = estimate_cell_damage(st, sim, tm, slot, tx, ty, es);
                    if lethal && (dmg_wo as f32) < (o.hp as f32) * (if vip { 0.50 } else { 0.85 }) {
                        sc += if vip { 15_000.0 } else { 4_400.0 };
                    }
                    if vip && !is_escape && atk_wo == 0 {
                        sc += 2_200.0; // Refund single-attacker penalty + reward 100% zero-threat VIP kill finisher!
                    }
                    let wins_now = alive_enemies.len() <= 1 || (es == ctx.boss_slot && !inp.rout_victory_only);
                    if !vip
                        && zero_items
                        && has_any_heal_source
                        && hp_ratio < 0.40
                        && !is_escape
                        && !is_boss_strike
                        && !allow_risky_breach
                        && !wins_now
                        && (dmg_wo as u16) >= o.hp
                    {
                        sc -= 5_500.0; // Critically wounded 0-item fighter: retreat & heal instead of suiciding for 1 non-winning kill!
                    }
                    sc += if wins_now { 6_500.0 } else { 1_450.0 };
                    if es == ctx.boss_slot && is_boss_strike {
                        sc += 3_600.0;
                    }
                    if !is_escape && !lethal && atk_wo <= 1 && lv99_rank < 3 {
                        let boss_k = es == ctx.boss_slot;
                        sc += match lv99_rank {
                            0 => if boss_k { 5_200.0 } else { 1_750.0 },
                            1 => if boss_k { 1_850.0 } else { 850.0 },
                            _ => if boss_k { 950.0 } else { 420.0 },
                        };
                    } else if !is_escape && !lethal && !wins_now && o.level >= 99 && alive_enemies.len() >= 2 {
                        sc -= 450.0; // Lv.99 officer yields safe non-urgent kills to <Lv.99 climbers!
                    }
                    if (is_funnel_carry || is_farm || (ctx.nearby_charging_enemies == 0 && alive_enemies.len() <= 3))
                        && vip
                        && !is_escape
                        && !lethal
                        && atk_wo == 0
                        && o.level < 35
                    {
                        sc += 1_800.0; // Early/mid VIP safe-kill priority strictly when safe (no live chargers!)
                    }
                    if !is_escape
                        && !vip
                        && !wins_now
                        && (ctx.nearby_charging_enemies == 0
                            || (ctx.nearby_charging_enemies <= 2 && vip_soften_pos.is_some()))
                        && (is_funnel_carry || is_farm || ctx.tracked_ours.len() <= 6 || alive_enemies.len() <= 3)
                        && !uctx.vip_threateners.contains(&es)
                        && alive_enemies.len() >= 2
                    {
                        if let Some((vx, vy, vrmax)) = vip_unacted_kill {
                            let my_higher_carry = ctx.leader_slot != NONE
                                && inp.exp_weights[slot as usize] > inp.exp_weights[ctx.leader_slot as usize] * 1.15;
                            if !my_higher_carry && manhattan(vx, vy, eu.x as usize, eu.y as usize) <= vrmax {
                                sc -= if vip_soften_pos.is_some() { 2_200.0 } else { 1_650.0 }; // Yield safe cleanup kills to unacted <Lv.20 VIP!
                            }
                        }
                    }
                    if (is_funnel_carry
                        || uctx.role_plan.squad_avg_level < 16.0
                        || (ctx.nearby_charging_enemies == 0 && (is_farm || alive_enemies.len() <= 3)))
                        && !is_escape
                        && !uctx.vip_threateners.contains(&es)
                    {
                        if let Some((rs, rx, ry, rmax)) = rank0_unacted_carry {
                            let ro = sim.officer_of(rs);
                            let early_sb = uctx.role_plan.squad_avg_level < 16.0 && ro.level < 15;
                            let vip_lagging = vip && o.level + 4 <= ro.level;
                            let boss_yield = es == ctx.boss_slot && (lv99_rank >= 1 || (vip && early_sb && !vip_lagging));
                            let reg_yield = !wins_now
                                && !vip_lagging
                                && (lv99_rank >= 2 || (early_sb && (lv99_rank >= 1 || vip)))
                                && (alive_enemies.len() >= 2 || early_sb);
                            if (boss_yield || reg_yield) && manhattan(rx, ry, eu.x as usize, eu.y as usize) <= rmax {
                                let ru = &sim.units[rs as usize];
                                let r_dmg = physical_damage(
                                    attack_power(ro, ru.morale, &st.items),
                                    defence_power(eo, eu.morale, &st.items),
                                    ro.cls,
                                    eo.cls,
                                    sim.terrain_at(st, eu.x as usize, eu.y as usize),
                                    eo.hp,
                                    false,
                                );
                                if r_dmg >= eo.hp {
                                    sc -= if boss_yield { 2_800.0 } else { 2_400.0 }; // Yield kill to unacted Rank #0 carry who can 1-shot!
                                }
                            }
                        }
                    }
                } else if is_boss_strike && es == ctx.boss_slot {
                    let clock_b = if !inp.rout_victory_only && ctx.rem_turns <= ctx.finish_buffer + 4 {
                        3_800.0 + (dmg as f32) * 1.45
                    } else {
                        1_450.0 + (dmg as f32) * 0.90
                    };
                    sc += clock_b;
                } else if is_farm && protected_sb {
                    let sb_hp_r = (eo.hp as f32) / eo_mhp;
                    let has_zero_dmg_tac = castable[..castable_len].iter().any(|&t| (15..=20).contains(&t) || t >= 30);
                    let free_poke = raw_counter <= 0.0 && attackers == 0;
                    let safe_rec_poke = foe_on_rec && sb_hp_r >= 0.56 && (raw_counter <= 0.0 || (eu.flags & unit_flag::CONFUSED) != 0);
                    let d_sb_now = manhattan(tx, ty, eu.x as usize, eu.y as usize);
                    let should_walk_for_tac = farm_phase_b
                        && has_zero_dmg_tac
                        && o.level < 99
                        && raw_exp <= 6
                        && d_sb_now > 2
                        && (eu.mode == ai_mode::HOLD || (eu.flags & unit_flag::CONFUSED) != 0);
                    let sb_poke_bonus = if should_walk_for_tac {
                        -450.0 // Walk onto immune diagonal for +8 EXP/turn #15 Confuse instead of +4 EXP ranged poke from distance 3+!
                    } else if has_zero_dmg_tac && (raw_exp <= 8 || !foe_on_rec || sb_hp_r < 0.65) {
                        if vip { 340.0 } else { 220.0 }
                    } else if free_poke || (!has_zero_dmg_tac && safe_rec_poke) {
                        if vip { 1_750.0 } else { 1_550.0 }
                    } else if vip {
                        1_350.0
                    } else {
                        820.0
                    };
                    let dmg_pen_w = if foe_on_rec && sb_hp_r >= 0.55 && eo.hp.saturating_sub(dmg) >= 450 {
                        0.08
                    } else {
                        0.55
                    };
                    sc += sb_poke_bonus - (dmg as f32) * dmg_pen_w;
                } else {
                    sc += 240.0 + (dmg as f32) * 0.38;
                    if !is_escape && es != ctx.boss_slot {
                        if let Some((rs, rx, ry, rmax)) = rank0_unacted_carry {
                            let post_hp = eo.hp.saturating_sub(dmg);
                            if post_hp >= 1 && manhattan(rx, ry, eu.x as usize, eu.y as usize) <= rmax {
                                let ro = sim.officer_of(rs);
                                let ru = &sim.units[rs as usize];
                                let r_dmg = physical_damage(
                                    attack_power(ro, ru.morale, &st.items),
                                    defence_power(eo, eu.morale, &st.items),
                                    ro.cls,
                                    eo.cls,
                                    sim.terrain_at(st, eu.x as usize, eu.y as usize),
                                    post_hp,
                                    false,
                                );
                                if eo.hp > r_dmg && post_hp <= r_dmg {
                                    sc += 1_050.0; // Soften full-HP enemy cleanly into 1-shot kill range for unacted Rank #0 carry!
                                }
                            }
                        } else if !vip && (is_farm || is_funnel_carry || ctx.tracked_ours.len() <= 6) {
                            if let Some((vx, vy, _)) = vip_soften_pos {
                                let post_hp = eo.hp.saturating_sub(dmg);
                                if post_hp >= 1
                                    && post_hp <= 145
                                    && manhattan(vx, vy, eu.x as usize, eu.y as usize) <= 6
                                {
                                    sc += 750.0; // Soften non-boss enemy into safe 1-hit kill range for nearby early VIP!
                                }
                            }
                        }
                    }
                }

                offer(ScoredAction {
                    action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Attack, id: 0, target: es },
                    score: sc,
                    cat_score: sc,
                    expected_exp: raw_exp,
                    kills,
                    category: if kills { 1 } else { 2 },
                });
            }
        }

        // --- Category 3 & 4: TACTICS ---
        for ci in 0..castable_len {
            let tid = castable[ci];
            let p = TACTIC_POWER[tid as usize];
            if tid <= 14 {
                let elem = tid / 5;
                if elem == 0 && WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN {
                    continue;
                }
                let nf = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    let eu = &sim.units[es as usize];
                    let eo = sim.officer_of(es);
                    let terr = sim.terrain_at(st, eu.x as usize, eu.y as usize);
                    if !tactic_terrain_ok(elem, terr) {
                        continue;
                    }
                    let base = ((p as i32) * 4 + elem as i32 + 2) * 100
                        + ((o.level as i32 * o.intel as i32) / 50 + o.intel as i32) * 2
                        - ((eo.level as i32 * eo.intel as i32) / 50)
                        - eo.intel as i32;
                    let mut est_dmg = base.max(60);
                    if resists_tactics(eo.cls) {
                        est_dmg /= 2;
                    }
                    let kills = est_dmg >= eo.hp as i32;
                    let free_esc_tac = !lethal
                        && attackers == 0
                        && prog >= 2
                        && !ctx.escape_cells[tidx]
                        && ctx.rem_turns > ctx.escape_turns_needed + 3;
                    if is_escape && (vip || can_exit) && !free_esc_tac && (!kills || prog < 2) {
                        continue;
                    }
                    let tac_min_prog = if is_nonvip_special_runner && my_duels.iter().any(|d| d.ends_battle) {
                        (max_any_prog - 1).max(2)
                    } else {
                        2
                    };
                    if is_special_win && is_special_runner && uctx.switch_target.is_none() && (!kills || prog < tac_min_prog) {
                        continue;
                    }
                    let allow_boss_cork = inp.exit_bonus_exp <= inp.combat_bonus_exp || ctx.rem_turns <= ctx.finish_buffer + 8;
                    let foe_boss_dist = uctx.goal_dist.map_or(0xffff, |gm| gm[eu.y as usize * st.width + eu.x as usize]);
                    let blocks_boss_corridor = allow_boss_cork && (max_any_prog <= 1 || foe_boss_dist <= my_dist);
                    if is_boss_strike
                        && !blocks_boss_corridor
                        && !vip
                        && !inp.rout_victory_only
                        && ctx.boss_slot != NONE
                        && es != ctx.boss_slot
                        && ctx.rem_turns <= ctx.finish_buffer + 8
                        && my_dist > 3
                        && my_dist < 0xffff
                        && !kills
                        && prog <= 0
                    {
                        continue;
                    }
                    let protected_defect = ctx.rem_turns > 1
                        && inp.duels.iter().any(|d| {
                            (d.is_defect || d.is_map_unlock || (is_special_win && d.ends_battle && ctx.rem_turns > 3))
                                && d.enemy_slot == es
                                && sim.units[d.ally_slot as usize].status == status::FIELD
                        });
                    let is_protected_boss = !inp.rout_victory_only && es == ctx.boss_slot;
                    let protected_sb = spare_sb && (es == ctx.sandbag_slot || is_protected_boss || alive_enemies.len() <= 1);
                    let eo_mhp = max_hp(eo).max(1) as f32;
                    let foe_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
                    let low_mp_rec_farm = is_farm
                        && (protected_sb || (spare_sb && protected_defect))
                        && !kills
                        && TACTIC_MP[tid as usize] <= 6
                        && (eo.hp as i32) - est_dmg * 3 / 2 >= (if foe_on_rec { 240 } else { 280 })
                        && ((foe_on_rec && (eo.hp as f32) >= eo_mhp * 0.45)
                            || (!ctx.has_band_unit && !ctx.has_area_heal && (eo.hp as f32) >= eo_mhp * 0.50));
                    if protected_defect && !low_mp_rec_farm {
                        continue;
                    }
                    let boss_blocking_sole_exit = inp.escape_coords.len() == 1
                        && eu.x == inp.escape_coords[0].0
                        && eu.y == inp.escape_coords[0].1;
                    let boss_threatens_crit_vip = uctx.vip_hp_ratio < 0.45 && uctx.vip_threateners.contains(&es);
                    let spare_boss_for_exit = !is_boss_strike
                        && inp.exit_bonus_exp > inp.combat_bonus_exp
                        && ctx.escape_reachable
                        && !inp.escape_coords.is_empty()
                        && !inp.rout_victory_only
                        && es == ctx.boss_slot
                        && !boss_blocking_sole_exit
                        && !boss_threatens_crit_vip
                        && live_rem_turns > 3;
                    if spare_boss_for_exit && (kills || (eo.hp as i32) - est_dmg * 3 / 2 < 260) {
                        continue;
                    }
                    let live_ours_cnt_t = ctx
                        .tracked_ours
                        .iter()
                        .filter(|&&os| sim.units[os as usize].status == status::FIELD)
                        .count();
                    let dir_keep_alive_t = inp.directive.active
                        && !dir_closeout
                        && !is_boss_strike
                        && !is_escape
                        && inp.directive.is_keep_alive(es)
                        && !(ctx.boss_actively_charging
                            && es == ctx.boss_slot
                            && (inp.directive.win_method != 1 || uctx.vip_hp_ratio < 0.60 || live_ours_cnt_t <= 2))
                        && !boss_blocking_sole_exit
                        && !boss_threatens_crit_vip
                        && live_rem_turns > 3;
                    if dir_keep_alive_t && (kills || (eo.hp as i32) - est_dmg * 3 / 2 < 140) {
                        continue;
                    }
                    let duel_kill_protected = ctx.rem_turns >= 4
                        && !is_boss_strike
                        && !is_escape
                        && !ctx.pace_tight
                        && alive_enemies.len() <= 3
                        && ctx.nearby_charging_enemies <= 2
                        && uctx.vip_hp_ratio >= 0.72
                        && (kills || (eo.hp as i32) - est_dmg * 5 / 4 <= 0)
                        && inp.duels.iter().any(|d| {
                            if !d.gives_duel_exp || d.enemy_slot != es || d.ally_slot == slot {
                                return false;
                            }
                            if d.ends_battle && inp.exit_bonus_exp > inp.combat_bonus_exp {
                                return false;
                            }
                            let du = &sim.units[d.ally_slot as usize];
                            if du.status != status::FIELD {
                                return false;
                            }
                            let doff = sim.officer_of(d.ally_slot);
                            let d_hp_ok = (doff.hp as u32) * 100 >= (max_hp(doff).max(1) as u32) * 45;
                            let max_d = if d.ends_battle && alive_enemies.len() <= 2 { 8 } else { 5 };
                            d_hp_ok && manhattan(du.x as usize, du.y as usize, eu.x as usize, eu.y as usize) <= max_d
                        });
                    if duel_kill_protected {
                        continue;
                    }
                    if protected_sb
                        && !low_mp_rec_farm
                        && (kills
                            || (eo.hp as i32) - est_dmg * 3 / 2 < 180
                            || (is_farm && (!foe_on_rec || (eo.hp as f32) < eo_mhp * 0.72)))
                    {
                        continue;
                    }
                    let raw_exp = combat_exp(true, o.level, eo.level, kills, es) as i32;
                    let missing_r = 1.0 - (eo.hp as f32) / eo_mhp;
                    let esc_tac_rescue = if is_escape
                        && !vip
                        && (uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 6)
                            || inp.escape_coords.iter().any(|&(ex, ey)| manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize) <= 3))
                    {
                        rescue_pull
                    } else {
                        0.0
                    };
                    let mut sc = pos_sc + vip_pos_adj + act_prog_bonus + esc_tac_rescue + (raw_exp as f32) * 22.0 * w_exp + (est_dmg as f32) * 0.50 - (TACTIC_MP[tid as usize] as f32) * 2.2;
                    if vip && o.level < 15 && !is_escape && !lethal && attackers == 0 && !protected_sb {
                        sc += 650.0 + if kills { 1_350.0 } else { 0.0 };
                    }
                    if low_mp_rec_farm && o.level < 99 {
                        // 4-MP #0 Fire / 5-MP #5 Water on recovery-tile sandbag yields up to +16 EXP/cast (4x EXP/MP vs #15!) from 100% immune diagonal!
                        sc += if raw_exp >= 10 && (vip || lv99_rank == 0) {
                            1_450.0
                        } else if raw_exp >= 8 {
                            850.0
                        } else {
                            220.0
                        } - (est_dmg as f32) * 0.42;
                    }
                    if !protected_sb {
                        let dt_k = defeat_trigger_kind(inp, sim, es);
                        if dt_k > 0 {
                            sc += if kills { 4_200.0 } else { 1_700.0 };
                        } else if dt_k < 0 {
                            sc -= if kills { 5_800.0 } else { 2_200.0 };
                        }
                        sc += missing_r * 950.0;
                        if es == uctx.focus_slot {
                            sc += 950.0;
                            if !kills && foe_on_rec && !is_farm {
                                sc += 420.0;
                            }
                        } else if !kills && foe_on_rec && !is_farm && (est_dmg as f32) < eo_mhp * 0.22 && (eu.flags & unit_flag::CONFUSED) == 0 {
                            sc -= 360.0;
                        }
                        if inp.directive.is_focus(es) {
                            sc += if kills { 950.0 } else { 650.0 };
                        }
                        if !dir_closeout
                            && inp.directive.is_keep_alive(es)
                            && !(ctx.boss_actively_charging && es == ctx.boss_slot && inp.directive.win_method != 1)
                            && kills
                        {
                            sc -= 4_800.0;
                        }
                        let is_on_exit_tile_t = ctx.escape_reachable
                            && !inp.escape_coords.is_empty()
                            && inp.escape_coords.iter().any(|&(ex, ey)| eu.x == ex && eu.y == ey);
                        let vip_close_to_exit_cork_t = is_on_exit_tile_t
                            && !vip
                            && !can_exit
                            && !is_farm
                            && !is_survive_hold
                            && uctx.vip_pos.map_or(false, |(vx, vy)| {
                                ctx.escape_map.as_ref().map_or(false, |em| em[vy * st.width + vx] <= 10)
                                    || manhattan(vx, vy, eu.x as usize, eu.y as usize) <= 6
                            });
                        if vip_close_to_exit_cork_t {
                            sc += choke_pen + lethal_pen + if kills { 7_500.0 } else { 4_200.0 };
                        } else if is_escape && !vip && (choke_pen > 0.0 || lethal_pen > 0.0) {
                            let is_corridor_cork = ctx.escape_map.as_ref().map_or(false, |emap| {
                                let raw_vip_d = uctx.vip_pos.map_or(0xffff, |(vx, vy)| emap[vy * st.width + vx]);
                                let fidx = eu.y as usize * st.width + eu.x as usize;
                                let foe_raw_d = emap[fidx];
                                let foe_f = if fidx < ctx.frontage.len() { ctx.frontage[fidx] } else { 4 };
                                let my_raw_d = emap[ty * st.width + tx];
                                let directly_blocking_vip = uctx.vip_pos.map_or(false, |(vx, vy)| {
                                    manhattan(tx, ty, vx, vy) <= 1 && my_raw_d < raw_vip_d
                                });
                                let foe_corks_bridge = foe_f <= 2
                                    && foe_raw_d < raw_vip_d
                                    && uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 4);
                                (!directly_blocking_vip || foe_corks_bridge) && raw_vip_d < 0xffff && foe_raw_d < raw_vip_d && manhattan(eu.x as usize, eu.y as usize, tx, ty) <= 2
                            });
                            if is_corridor_cork {
                                sc += choke_pen + if kills { 2_800.0 } else { 1_100.0 };
                                if !can_exit && lethal_pen > 0.0 {
                                    sc += lethal_pen * 0.80;
                                }
                            }
                        }
                    }
                    let boss_blocking_sole_exit = inp.escape_coords.len() == 1
                        && eu.x == inp.escape_coords[0].0
                        && eu.y == inp.escape_coords[0].1;
                    let boss_threatens_crit_vip = uctx.vip_hp_ratio < 0.45 && uctx.vip_threateners.contains(&es);
                    let spare_boss_tac = !is_boss_strike
                        && inp.exit_bonus_exp > inp.combat_bonus_exp
                        && ctx.escape_reachable
                        && !inp.escape_coords.is_empty()
                        && !inp.rout_victory_only
                        && es == ctx.boss_slot
                        && !boss_blocking_sole_exit
                        && !boss_threatens_crit_vip
                        && live_rem_turns > 3;
                    if spare_boss_tac {
                        let boss_exit_min = ((((max_hp(eo) as u32) * 35) / 100).max(280)) as u16;
                        if kills || (eo.hp as i32) - est_dmg * 3 / 2 < (npc_boss_exit_floor.max(boss_exit_min) as i32) {
                            continue;
                        }
                    }
                    if kills {
                        sc += 1_350.0;
                        let wins_now = alive_enemies.len() <= 1 || (es == ctx.boss_slot && !inp.rout_victory_only);
                        if !is_escape && !lethal && attackers <= 1 && lv99_rank < 3 {
                            let boss_k = es == ctx.boss_slot;
                            sc += match lv99_rank {
                                0 => if boss_k { 2_600.0 } else { 1_150.0 },
                                1 => if boss_k { 1_450.0 } else { 620.0 },
                                _ => if boss_k { 750.0 } else { 300.0 },
                            };
                        }
                        if (is_funnel_carry || uctx.role_plan.squad_avg_level < 16.0)
                            && !is_escape
                            && !wins_now
                            && !uctx.vip_threateners.contains(&es)
                        {
                            if let Some((rs, rx, ry, rmax)) = rank0_unacted_carry {
                                let ro = sim.officer_of(rs);
                                let early_sb_t = uctx.role_plan.squad_avg_level < 16.0 && ro.level < 15;
                                let vip_lagging = vip && o.level + 4 <= ro.level;
                                if !vip_lagging
                                    && (lv99_rank >= 2 || (early_sb_t && (lv99_rank >= 1 || vip)))
                                    && (alive_enemies.len() >= 2 || early_sb_t)
                                    && manhattan(rx, ry, eu.x as usize, eu.y as usize) <= rmax
                                {
                                    sc -= 2_200.0;
                                }
                            }
                        }
                    }
                    if uctx.vip_threateners.contains(&es) && !vip {
                        sc += 950.0;
                    }
                    if is_boss_strike && es == ctx.boss_slot {
                        sc += if !inp.rout_victory_only && ctx.rem_turns <= ctx.finish_buffer + 4 {
                            3_400.0
                        } else {
                            1_350.0
                        };
                    }
                    if is_special_win && !vip {
                        let min_sw_d = inp
                            .treasures
                            .iter()
                            .filter(|tr| tr.is_switch)
                            .map(|tr| manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize))
                            .min()
                            .unwrap_or(99);
                        if min_sw_d == 0 {
                            sc += if kills { 4_200.0 } else { 3_200.0 };
                        } else if min_sw_d <= 2 {
                            sc += if kills { 2_000.0 } else { 1_200.0 };
                        }
                    }
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Tactic, id: tid, target: es },
                        score: sc,
                        cat_score: sc,
                        expected_exp: raw_exp,
                        kills,
                        category: 3,
                    });
                }
            } else if tid <= 17 {
                if is_special_win && is_special_runner && uctx.switch_target.is_none() && prog < 2 {
                    continue;
                }
                let keep_boss_mp = is_farm
                    && ctx.boss_on_rec
                    && ctx.sandbag_slot == ctx.boss_slot
                    && ctx.rem_turns <= ctx.finish_buffer + 12
                    && !is_band
                    && !is_supply
                    && !vip
                    && !adj_other_band(tx, ty)
                    && u.mp < TACTIC_MP[tid as usize].saturating_add(8);
                let nf = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    let eu = &sim.units[es as usize];
                    let is_protected_boss = !inp.rout_victory_only && es == ctx.boss_slot;
                    let protected_sb = spare_sb && (es == ctx.sandbag_slot || is_protected_boss || alive_enemies.len() <= 1);
                    let already_conf = (eu.flags & unit_flag::CONFUSED) != 0;
                    if already_conf && keep_boss_mp {
                        continue;
                    }
                    let vip_or_r0_safe_conf = (vip || lv99_rank <= 2 || is_cohort_climber)
                        && o.level < 99
                        && !is_farm
                        && !is_escape
                        && !ctx.pace_tight
                        && !ctx.hold_boss_cleanup
                        && !is_boss_strike
                        && !lethal
                        && attackers == 0
                        && prog >= (max_safe_prog - 2).max(0)
                        && u.mp >= TACTIC_MP[tid as usize].saturating_add(if vip || is_cohort_climber { 6 } else { 12 });
                    let safe_idle_conf = already_conf
                        && !is_farm
                        && !is_escape
                        && !ctx.pace_tight
                        && !is_boss_strike
                        && !lethal
                        && attackers == 0
                        && ((is_survive_hold && u.mp >= TACTIC_MP[tid as usize].saturating_add(4))
                            || vip_or_r0_safe_conf
                            || (!ctx.hold_boss_cleanup && prog >= (max_safe_prog - 1).max(1) && u.mp >= TACTIC_MP[tid as usize].saturating_add(12)));
                    if already_conf && !is_farm && !safe_idle_conf {
                        continue;
                    }
                    if protected_sb && eu.morale < 5 {
                        continue; // Never trigger CONFUSED && morale==0 rout on protected sandbag!
                    }
                    let eo = sim.officer_of(es);
                    if is_farm && vip && attackers > 0 {
                        continue; // VIP NEVER steps into live enemy attack range during SafeFarm just to cast #15 Confuse!
                    }
                    if is_farm
                        && (farm_phase_b || vip || (3..=5).contains(&o.cls) || hp_ratio < 0.85)
                        && eu.mode == ai_mode::HOLD
                        && CLASS_ATTACK_TYPE[eo.cls as usize] == 0
                        && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                    {
                        continue; // Never stand orthogonally adjacent (d=1) to a HOLD melee just to cast #15 when diagonals are 100% immune!
                    }
                    let threat_val = ((eo.force as f32) + (eo.lead as f32)) * 5.5
                        + if eo.hp >= 600 { 420.0 } else { 0.0 };
                    let mut sc = pos_sc
                        + vip_pos_adj
                        + act_prog_bonus
                        + 8.0 * (if is_farm || (is_survive_hold && !lethal && attackers == 0) { 44.0 } else if safe_idle_conf { 16.0 } else { 22.0 }) * w_exp
                        + (if is_farm || (is_survive_hold && safe_idle_conf) { 920.0 } else if safe_idle_conf { 180.0 } else { threat_val })
                        + (if is_safe_kite && !already_conf && !vip { 480.0 } else { 0.0 })
                        + (if vip_or_r0_safe_conf && !already_conf { 260.0 } else if is_funnel_carry && vip && o.level < 35 && attackers == 0 && !lethal { 650.0 } else { 0.0 })
                        - (TACTIC_MP[tid as usize] as f32) * (if is_farm || is_survive_hold { 8.0 } else { 1.8 });
                    let needs_mobile_backup = is_farm
                        && farm_phase_b
                        && es >= PLAYER_SLOTS as u8
                        && ((uctx.sb_backup_confuse_mask >> (es as usize - PLAYER_SLOTS)) & 1) != 0;
                    if is_farm && eu.mode != ai_mode::HOLD && (!already_conf || needs_mobile_backup) {
                        sc += if !already_conf { 2_900.0 } else { 2_350.0 }; // 2-caster redundant confuse lock on mobile sandbag!
                    }
                    if !vip && !can_exit && !safe_idle_conf && (uctx.vip_threateners.contains(&es) || is_escape) {
                        sc += 1_250.0;
                    }
                    if is_escape && (vip || can_exit) && (attackers > 0 || prog < (max_safe_prog - 1).max(2)) {
                        sc -= 2_800.0; // Exit runner / VIP never detours into enemies or stalls sprint just to cast Confuse!
                    }
                    if is_escape && !vip && (choke_pen > 0.0 || lethal_pen > 0.0) {
                        let is_corridor_cork = ctx.escape_map.as_ref().map_or(false, |emap| {
                            let raw_vip_d = uctx.vip_pos.map_or(0xffff, |(vx, vy)| emap[vy * st.width + vx]);
                            let foe_raw_d = emap[eu.y as usize * st.width + eu.x as usize];
                            let my_raw_d = emap[ty * st.width + tx];
                            let directly_blocking_vip = uctx.vip_pos.map_or(false, |(vx, vy)| {
                                manhattan(tx, ty, vx, vy) <= 1 && my_raw_d < raw_vip_d
                            });
                            !directly_blocking_vip && raw_vip_d < 0xffff && foe_raw_d < raw_vip_d && manhattan(eu.x as usize, eu.y as usize, tx, ty) <= 2
                        });
                        if is_corridor_cork {
                            sc += choke_pen + 400.0;
                            if !can_exit {
                                sc += lethal_pen * 0.80;
                            }
                        }
                    }
                    if crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize) && !is_farm {
                        sc += if es == ctx.boss_slot && alive_enemies.len() <= 3 { 1_650.0 } else { 450.0 };
                    }
                    if !vip && !is_farm && (eu.flags & unit_flag::CONFUSED) == 0 && (ctx.hold_boss_cleanup || is_boss_strike || style == PolicyStyle::Assault) {
                        let (dmg_wo, _, atk_wo) = estimate_cell_damage(st, sim, tm, slot, tx, ty, es);
                        if lethal && (dmg_wo as f32) < (o.hp as f32) * 0.85 {
                            sc += 2_600.0; // Confusing the primary threat neutralizes lethal incoming damage!
                        } else if attackers >= 2 && atk_wo < attackers {
                            sc += 950.0;
                        }
                    }
                    if es == ctx.boss_slot {
                        sc += if ctx.hold_boss_cleanup || ctx.boss_actively_charging { 1_650.0 } else { 1_150.0 };
                    }
                    if is_special_win && !vip && !already_conf {
                        let min_sw_d = inp
                            .treasures
                            .iter()
                            .filter(|tr| tr.is_switch)
                            .map(|tr| manhattan(eu.x as usize, eu.y as usize, tr.x as usize, tr.y as usize))
                            .min()
                            .unwrap_or(99);
                        if min_sw_d == 0 {
                            sc += 2_200.0;
                        } else if min_sw_d <= 2 {
                            sc += 900.0;
                        }
                    }
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Tactic, id: tid, target: es },
                        score: sc,
                        cat_score: sc,
                        expected_exp: 8,
                        kills: false,
                        category: 3,
                    });
                }
            } else if tid <= 20 {
                let keep_boss_mp = is_farm
                    && ctx.boss_on_rec
                    && ctx.sandbag_slot == ctx.boss_slot
                    && ctx.rem_turns <= ctx.finish_buffer + 12
                    && !is_band
                    && !is_supply
                    && !vip
                    && !adj_other_band(tx, ty)
                    && u.mp < TACTIC_MP[tid as usize].saturating_add(8);
                let mdrop_pad: u8 = if !has_hp_heal_cap && !is_band && !is_supply { 4 } else { 10 };
                let unmaxed_mdrop = o.level < 99 && inp.exp_weights[slot as usize] > 0.0;
                let climber_mdrop = o.level < 99
                    && (lv99_rank <= 2 || is_cohort_climber || (o.level < 35 && (6..=8).contains(&o.cls)))
                    && !ctx.hold_boss_cleanup
                    && prog >= (max_safe_prog - 2).max(0)
                    && u.mp >= TACTIC_MP[tid as usize].saturating_add(mdrop_pad);
                let safe_combat_mdrop = !is_farm
                    && !is_escape
                    && !ctx.pace_tight
                    && !is_boss_strike
                    && !lethal
                    && attackers == 0
                    && ((is_survive_hold && u.mp >= TACTIC_MP[tid as usize].saturating_add(4))
                        || climber_mdrop
                        || (!ctx.hold_boss_cleanup
                            && prog >= (max_safe_prog - 1).max(1)
                            && u.mp >= TACTIC_MP[tid as usize].saturating_add(mdrop_pad)));
                if (!is_farm || keep_boss_mp || !unmaxed_mdrop) && !safe_combat_mdrop {
                    continue;
                }
                let nf = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    let eu = &sim.units[es as usize];
                    let eo = sim.officer_of(es);
                    let is_clean_zombie = is_farm && eu.morale == 0 && (eu.flags & unit_flag::CONFUSED) == 0;
                    let is_protected_boss = !inp.rout_victory_only && es == ctx.boss_slot;
                    let protected_sb = spare_sb && (es == ctx.sandbag_slot || is_protected_boss || alive_enemies.len() <= 1);
                    // Clean Zombies (morale == 0 && !Confused) NEVER rout from #18/#19/#20 -> infinite +8 EXP punching bag in SafeFarm!
                    // For non-zombie protected sandbags, guarantee post-morale >= 6 so it never hits 0 while confused!
                    let md = crate::engine::rules::morale_drop(o, eo, p, eu.morale);
                    let has_confuse_alt = castable[..castable_len].iter().any(|&t| (15..=17).contains(&t));
                    if !is_clean_zombie
                        && protected_sb
                        && (eu.morale <= md.saturating_add(5) || eu.morale <= 15 || (is_farm && has_confuse_alt && eu.morale <= 22))
                    {
                        continue;
                    }
                    let zombie_bonus = if is_clean_zombie { 450.0 } else { 0.0 };
                    let sc = pos_sc
                        + vip_pos_adj
                        + (if safe_combat_mdrop && !is_survive_hold { (prog as f32) * prog_mult } else { act_prog_bonus })
                        + 8.0 * (if is_farm || is_survive_hold { 44.0 } else if climber_mdrop { 24.0 } else { 14.0 }) * w_exp
                        + (if is_farm || is_survive_hold { 860.0 } else if climber_mdrop { 260.0 } else { 110.0 })
                        + zombie_bonus
                        - (TACTIC_MP[tid as usize] as f32) * 1.1;
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Tactic, id: tid, target: es },
                        score: sc,
                        cat_score: sc,
                        expected_exp: 8,
                        kills: false,
                        category: 3,
                    });
                }
            } else if (21..=29).contains(&tid) {
                let hkind = heal_kind(tid);
                let na = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, true, None, &mut range_buf);
                let exp_gain = if is_band || is_supply { 12 } else { 8 };
                let est_heal_cap = ((p as f32 + 1.0) * 600.0) + ((o.level as f32 * o.intel as f32) / 20.0);
                let keep_boss_mp = is_farm
                    && ctx.boss_on_rec
                    && ctx.sandbag_slot == ctx.boss_slot
                    && ctx.rem_turns <= ctx.finish_buffer + 12
                    && !is_band
                    && !is_supply
                    && !vip
                    && !adj_other_band(tx, ty)
                    && u.mp < TACTIC_MP[tid as usize].saturating_add(8);
                for ai in 0..na {
                    let aslot = range_buf[ai];
                    let a_ctrl = st.is_controllable(aslot);
                    let a_npc_escort = !a_ctrl && inp.npc_exits.iter().any(|ne| ne.slot == aslot);
                    if !a_ctrl && !a_npc_escort && !is_farm {
                        continue; // Never waste combat turns healing/boosting random green NPCs (e.g. Cao Cao on Turn 45!)
                    }
                    let au = &sim.units[aslot as usize];
                    let ao = sim.officer_of(aslot);
                    if !heal_useful(hkind, ao, au.morale, (au.flags & unit_flag::CONFUSED) != 0) {
                        continue;
                    }
                    let a_mhp = max_hp(ao).max(1) as f32;
                    let a_missing = (a_mhp - (ao.hp as f32)).max(0.0);
                    let a_ratio = (ao.hp as f32) / a_mhp;
                    let a_vip = ctx.is_vip(aslot);
                    let a_danger = uctx.role_plan.is_in_danger(aslot, ao.hp, a_vip);
                    let hp_thresh = if a_vip {
                        0.84
                    } else if is_farm && farm_phase_b {
                        0.99
                    } else if is_farm {
                        0.88
                    } else if is_safe_kite {
                        0.78
                    } else if is_support || is_regroup {
                        0.72
                    } else if zero_items && !ctx.has_area_heal && !ctx.has_band_unit {
                        0.62 // On early/mid 0-item with no dedicated healers, keep hurt frontliners alive!
                    } else {
                        0.56
                    };
                    let danger_thresh = if a_vip {
                        0.90
                    } else if is_support || is_regroup {
                        0.82
                    } else {
                        0.74
                    };
                    let useful_hp = (hkind & 1) != 0 && (a_ratio < hp_thresh || (a_danger && a_ratio < danger_thresh));
                    let useful_cure = (hkind & 2) != 0 && ((au.flags & unit_flag::CONFUSED) != 0 || au.morale < 65);
                    let vip_safe_support = vip
                        && !is_escape
                        && !ctx.pace_tight
                        && !ctx.hold_boss_cleanup
                        && !is_boss_strike
                        && !lethal
                        && attackers == 0
                        && (ctx.nearby_enemies > 0 || prog >= (max_safe_prog - 1).max(0));
                    let funnel_rank0_mp_drain = is_funnel_carry
                        && lv99_rank <= 1
                        && o.level >= 28
                        && o.level < 99
                        && !is_escape
                        && !ctx.pace_tight
                        && !is_boss_strike
                        && !lethal
                        && attackers == 0
                        && prog >= (max_safe_prog - 2).max(0)
                        && u.mp >= TACTIC_MP[tid as usize].saturating_add(4);
                    let funnel_march_support = funnel_rank0_mp_drain
                        || (is_funnel_carry
                            && (lv99_rank < 3 || (vip && o.level < 40))
                            && !is_escape
                            && !ctx.pace_tight
                            && !ctx.hold_boss_cleanup
                            && !is_boss_strike
                            && !lethal
                            && attackers == 0
                            && prog >= (max_safe_prog - 1).max(0)
                            && u.mp >= TACTIC_MP[tid as usize].saturating_add(4));
                    let is_hp_heal_tac = (hkind & 1) != 0;
                    let half_mp: u8 = if is_supply && o.level < 24 {
                        ((max_mp(o) / 3).min(240) as u8).max(6)
                    } else if is_cohort_climber && !is_supply && TACTIC_MP[tid as usize] <= 6 {
                        8
                    } else {
                        ((max_mp(o) / 2).min(240) as u8).max(12)
                    };
                    let free_march_mp_pad: u8 = if is_hp_heal_tac {
                        half_mp
                    } else if is_band || is_supply {
                        6
                    } else if !has_hp_heal_cap {
                        4
                    } else {
                        10
                    };
                    let unmaxed_sup = o.level < 99 && inp.exp_weights[slot as usize] > 0.0;
                    let free_march_climber_sup = (vip || lv99_rank <= 2 || is_cohort_climber || is_band || is_supply)
                        && o.level < 99
                        && !is_escape
                        && !ctx.pace_tight
                        && !ctx.hold_boss_cleanup
                        && !is_boss_strike
                        && !lethal
                        && attackers == 0
                        && (ctx.nearby_charging_enemies == 0 || TACTIC_MP[tid as usize] <= 6)
                        && prog >= (max_safe_prog - 2).max(0)
                        && u.mp >= TACTIC_MP[tid as usize].saturating_add(free_march_mp_pad);
                    let advance_support = funnel_march_support
                        || free_march_climber_sup
                        || (!vip
                            && !is_escape
                            && !ctx.pace_tight
                            && !ctx.hold_boss_cleanup
                            && !is_boss_strike
                            && !lethal
                            && attackers == 0
                            && prog >= (max_safe_prog - 1).max(0)
                            && u.mp >= TACTIC_MP[tid as usize].saturating_add(if is_hp_heal_tac { half_mp } else if !has_hp_heal_cap { 4 } else { 10 }));
                    let farm_idle_ok = unmaxed_sup
                        && (is_farm || is_tactic_burn)
                        && !keep_boss_mp
                        && (is_tactic_burn
                            || farm_phase_b
                            || is_band
                            || is_supply
                            || vip
                            || (ctx.nearby_charging_enemies == 0 && attackers == 0 && !lethal));
                    let can_idle_support = farm_idle_ok
                        || (is_survive_hold && !lethal && attackers == 0)
                        || vip_safe_support
                        || advance_support
                        || ((is_band || is_supply)
                            && !ctx.pace_tight
                            && !is_escape
                            && !lethal
                            && (!is_hp_heal_tac || u.mp >= TACTIC_MP[tid as usize].saturating_add(half_mp))
                            && (prog >= (max_safe_prog - 1).max(0) || (!ctx.hold_boss_cleanup && !is_boss_strike && ctx.nearby_enemies > 0)));
                    if dedicated_nonvip_exiter && aslot != slot && !a_vip {
                        continue; // Dedicated exit runner never stalls exit sprint to heal a non-VIP ally!
                    }
                    if !useful_hp && !useful_cure && !can_idle_support {
                        continue;
                    }
                    let pure_advance_idle = !useful_hp && !useful_cure && !farm_idle_ok && !is_survive_hold;
                    let mut sc = pos_sc
                        + (if vip { vip_pos_adj } else { 0.0 })
                        + (if pure_advance_idle { (prog as f32) * prog_mult } else { act_prog_bonus })
                        + (exp_gain as f32) * (if farm_idle_ok { 44.0 } else if funnel_rank0_mp_drain && lv99_rank == 0 { 36.0 } else if useful_hp || useful_cure { 22.0 } else if funnel_march_support { 28.0 } else if free_march_climber_sup { 22.0 } else if vip_safe_support { 20.0 } else { 14.0 }) * w_exp
                        + (if is_tactic_burn && !lethal && attackers == 0 && o.level < 99 {
                            if hkind == 2 { 3_600.0 } else { 3_200.0 }
                        } else if farm_idle_ok || (is_survive_hold && !lethal && attackers == 0) {
                            if (is_band || is_supply) && o.level < 24 {
                                920.0
                            } else if farm_phase_b && hkind == 2 {
                                1_050.0 // 4-MP #21 Cheer yields 2x EXP per MP vs 8-MP #15 Confuse!
                            } else if farm_phase_b && hkind == 1 {
                                860.0 // 6-MP #24 Heal yields 1.33x EXP per MP vs 8-MP #15 Confuse!
                            } else {
                                520.0
                            }
                        } else if funnel_rank0_mp_drain && lv99_rank == 0 && o.level >= 40 {
                            if hkind == 2 { 1_050.0 } else { 900.0 } // Beat +4 EXP non-killing pokes & WAIT with +8 flat EXP MP drain!
                        } else if funnel_march_support {
                            320.0
                        } else if free_march_climber_sup {
                            210.0
                        } else if advance_support {
                            95.0
                        } else {
                            0.0
                        })
                        - (TACTIC_MP[tid as usize] as f32) * (if is_farm { 28.0 } else if !a_danger && a_ratio >= 0.65 { 14.0 } else { 1.1 });
                    // Yield non-urgent #21/#24 support targets to unacted Rank #0 carry so Rank #0 drains MP first!
                    if (farm_phase_b || is_funnel_carry)
                        && lv99_rank >= 1
                        && !vip
                        && !is_band
                        && !is_supply
                        && !a_vip
                        && !a_danger
                        && a_ratio >= 0.72
                    {
                        if let Some((_, rx, ry, rmax)) = rank0_unacted_support {
                            if manhattan(rx, ry, au.x as usize, au.y as usize) <= rmax {
                                sc -= 1_400.0;
                            }
                        }
                    }
                    if vip_safe_support {
                        sc += 180.0; // Zero-risk VIP morale/heal support EXP inside the escort pocket!
                    }
                    if useful_hp {
                        let eff_heal = a_missing.min(est_heal_cap);
                        let heal_w = if a_vip { if is_escape { 3.6 } else { 2.2 } } else if is_support || is_regroup || is_farm { 1.15 } else { 0.65 };
                        sc += eff_heal * heal_w + if is_farm && a_ratio < 0.72 { 2_800.0 } else if a_ratio < 0.48 { 1_650.0 } else if is_farm && a_ratio < 0.86 { 1_950.0 } else if is_support || a_vip { 360.0 } else { 120.0 };
                        if a_vip && is_escape && a_ratio < 0.80 {
                            sc += 3_600.0; // Never leave a wounded escaping VIP unhealed when in range!
                        }
                        if a_danger {
                            sc += if a_vip { 4_200.0 } else if is_support || is_regroup { 1_650.0 } else { 850.0 };
                        }
                    }
                    if useful_cure {
                        if (au.flags & unit_flag::CONFUSED) != 0 {
                            sc += if a_vip { 6_500.0 } else { 1_200.0 };
                        } else {
                            sc += 280.0;
                        }
                    }
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Tactic, id: tid, target: aslot },
                        score: sc,
                        cat_score: sc,
                        expected_exp: exp_gain,
                        kills: false,
                        category: 4,
                    });
                }
            } else if tid >= 30 {
                let sub = (tid - 30) % 3;
                let hkind = heal_kind(tid);
                let na = units_in_range_into(st, sim, slot, sub | 0x80, tx, ty, true, None, &mut range_buf);
                if na == 0 {
                    continue;
                }
                let mut total_heal_val = 0.0f32;
                let mut urgent_cnt = 0usize;
                let mut vip_urgent = false;
                for ai in 0..na {
                    let aslot = range_buf[ai];
                    let au = &sim.units[aslot as usize];
                    let ao = sim.officer_of(aslot);
                    let a_mhp = max_hp(ao).max(1) as f32;
                    let a_ratio = (ao.hp as f32) / a_mhp;
                    let a_vip = ctx.is_vip(aslot);
                    let a_danger = uctx.role_plan.is_in_danger(aslot, ao.hp, a_vip);
                    if (hkind & 1) != 0 && (a_ratio < 0.80 || (a_danger && a_ratio < (if a_vip { 0.90 } else { 0.82 }))) {
                        total_heal_val += (a_mhp - ao.hp as f32) * (if a_vip { 2.0 } else { 0.95 });
                        if a_danger {
                            total_heal_val += if a_vip { 4_200.0 } else { 1_550.0 };
                            urgent_cnt += 1;
                            if a_vip {
                                vip_urgent = true;
                            }
                        } else if a_ratio < 0.55 || (a_vip && a_ratio < 0.72) {
                            urgent_cnt += 1;
                            if a_vip {
                                vip_urgent = true;
                            }
                        }
                    }
                    if (hkind & 2) != 0 && ((au.flags & unit_flag::CONFUSED) != 0 || au.morale < 65) {
                        if (au.flags & unit_flag::CONFUSED) != 0 {
                            total_heal_val += if a_vip { 6_200.0 } else { 420.0 };
                            urgent_cnt += 1;
                            if a_vip {
                                vip_urgent = true;
                            }
                        } else {
                            total_heal_val += 340.0;
                        }
                    }
                }
                let adj_band_here = adj_other_band(tx, ty);
                // NEVER waste 24-40 MP upgraded AoE (#31/#32/#34/#35) on 1 minor scratch; require >=2 urgent allies or VIP emergency!
                if sub > 0 && !is_tactic_burn && urgent_cnt < 2 && !vip_urgent {
                    continue;
                }
                let farm_keep_boss_mp = is_farm
                    && ctx.boss_on_rec
                    && ctx.sandbag_slot == ctx.boss_slot
                    && ctx.rem_turns <= ctx.finish_buffer + 12
                    && !is_band
                    && !is_supply
                    && !vip
                    && !adj_band_here;
                let sorc_safe_farm_area = is_farm
                    && farm_phase_b
                    && o.cls == CLASS_SORCERER
                    && o.level < 99
                    && ctx.rem_turns > ctx.finish_buffer + 8;
                let is_area_hp_heal = (hkind & 1) != 0;
                let area_mp_pad: u8 = if is_tactic_burn {
                    0
                } else if is_farm && !farm_keep_boss_mp {
                    if is_band { 4 } else if is_supply { 6 } else { 4 }
                } else if is_farm && farm_keep_boss_mp {
                    12
                } else if is_survive_hold {
                    8
                } else if is_area_hp_heal {
                    ((max_mp(o) / 2).min(240) as u8).max(20)
                } else if is_band || is_supply {
                    16
                } else {
                    16
                };
                let has_spare_mp = u.mp >= TACTIC_MP[tid as usize].saturating_add(area_mp_pad);
                let unmaxed_area = o.level < 99 && inp.exp_weights[slot as usize] > 0.0;
                let combat_idle_mp_ok = live_rem_turns <= 10
                    || (adj_band_here && (u.mp as u16) >= ((max_mp(o) * 60) / 100))
                    || (u.mp as u16) >= ((max_mp(o) * 82) / 100).max(TACTIC_MP[tid as usize] as u16 + 24);
                let idle_area_exp = sub == 0
                    && !is_escape
                    && !lethal
                    && attackers == 0
                    && o.level < 99
                    && ((is_tactic_burn && o.level < 99)
                        || (is_farm && unmaxed_area && ((!farm_keep_boss_mp && (farm_phase_b || is_band || is_supply || sorc_safe_farm_area || vip)) || has_spare_mp))
                        || is_survive_hold
                        || (has_spare_mp
                            && combat_idle_mp_ok
                            && !ctx.pace_tight
                            && !ctx.hold_boss_cleanup
                            && !is_boss_strike
                            && prog >= (max_safe_prog - 1).max(1)));
                let non_urgent_heal_ok = total_heal_val > 250.0 && (is_farm || urgent_cnt > 0 || combat_idle_mp_ok);
                if urgent_cnt > 0 || non_urgent_heal_ok || idle_area_exp {
                    let is_farm_area = is_tactic_burn
                        || (is_farm
                            && ((!farm_keep_boss_mp && (non_sb_foes == 0 || is_band || is_supply || sorc_safe_farm_area || vip)) || has_spare_mp));
                    let pure_adv_area = urgent_cnt == 0 && total_heal_val <= 250.0 && !is_farm_area && !is_survive_hold;
                    let sc = pos_sc
                        + (if vip { vip_pos_adj } else { 0.0 })
                        + (if pure_adv_area { (prog as f32) * prog_mult } else { act_prog_bonus })
                        + 8.0 * (if is_farm_area { 42.0 } else if urgent_cnt > 0 || total_heal_val > 250.0 { 26.0 } else { 18.0 }) * w_exp
                        + (if is_tactic_burn { 3_800.0 } else if is_farm_area || is_survive_hold { 620.0 } else if idle_area_exp { 160.0 } else { 0.0 })
                        + total_heal_val
                        + (urgent_cnt as f32) * 950.0
                        - (TACTIC_MP[tid as usize] as f32) * (if is_farm && urgent_cnt == 0 { 34.0 } else if urgent_cnt == 0 { 18.0 } else { 1.1 });
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Tactic, id: tid, target: NONE },
                        score: sc,
                        cat_score: sc,
                        expected_exp: 8,
                        kills: false,
                        category: 4,
                    });
                }
            }
        }

        // --- Category 4: HEALING ITEMS & TACTIC BOOKS (check every distinct item type so 술 never hides 콩/보리/쌀!) ---
        if !heal_items.is_empty() {
            let mut seen_item_ids = [false; 256];
            for &(idx, id) in &heal_items {
                if seen_item_ids[id as usize] {
                    continue;
                }
                seen_item_ids[id as usize] = true;
                let Some(spec) = healing_item_spec(id) else {
                    continue;
                };
                let na = units_in_range_into(st, sim, slot, spec.range_shape, tx, ty, true, None, &mut range_buf);
                if spec.area && na > 0 {
                    let mut need_val = 0.0f32;
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let ao = sim.officer_of(aslot);
                        let r = (ao.hp as f32) / (max_hp(ao).max(1) as f32);
                        let a_vip = ctx.is_vip(aslot);
                        let a_danger = uctx.role_plan.is_in_danger(aslot, ao.hp, a_vip);
                        if (spec.kind & 1) != 0 && (r < 0.65 || (a_danger && r < (if a_vip { 0.88 } else { 0.80 }))) {
                            need_val += (1.0 - r) * (if a_vip { 2_800.0 } else { 1_200.0 });
                            if a_danger {
                                need_val += if a_vip { 4_000.0 } else { 1_500.0 };
                            }
                        }
                    }
                    if need_val > 750.0 {
                        let sc = pos_sc + act_prog_bonus + need_val;
                        offer(ScoredAction {
                            action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Item, id: idx, target: NONE },
                            score: sc,
                            cat_score: sc,
                            expected_exp: 0,
                            kills: false,
                            category: 4,
                        });
                    }
                } else {
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let a_vip = ctx.is_vip(aslot);
                        if !st.is_controllable(aslot) && !a_vip {
                            continue;
                        }
                        let au = &sim.units[aslot as usize];
                        let ao = sim.officer_of(aslot);
                        if !heal_useful(spec.kind, ao, au.morale, (au.flags & unit_flag::CONFUSED) != 0) {
                            continue;
                        }
                        let a_mhp = max_hp(ao).max(1) as f32;
                        let a_missing = (a_mhp - ao.hp as f32).max(0.0);
                        let a_ratio = (ao.hp as f32) / a_mhp;
                        let a_danger = if aslot == slot {
                            eff_dmg > 0.0 && (eff_dmg >= (ao.hp as f32) * (if a_vip { 0.62 } else { 0.88 }) || lethal)
                        } else {
                            uctx.role_plan.is_in_danger(aslot, ao.hp, a_vip)
                        };
                        let scarce_rec = ctx.total_team_hp_items <= 8 && (!ctx.all_rec_coords.is_empty() || ctx.has_heal_tactic);
                        let exit_wins_now = is_escape
                            && !can_exit
                            && !hold_exit_soft
                            && !suppress_exit_tile
                            && ctx.escape_reachable
                            && ctx.escape_map.as_deref().map_or(false, |em| {
                                let er = ctx.exit_runner_slot(inp, sim);
                                if er != NONE && sim.units[er as usize].status == status::FIELD {
                                    let eu = &sim.units[er as usize];
                                    let eo = sim.officer_of(er);
                                    let ed = em[eu.y as usize * st.width + eu.x as usize];
                                    ed <= (move_points(eo, &st.items) as u16)
                                } else {
                                    false
                                }
                            });
                        if (exit_wins_now || (is_escape && can_exit && !hold_exit_soft)) && !a_vip {
                            continue;
                        }
                        let a_on_rec = if aslot == slot {
                            crate::engine::ai::on_recovery_terrain_sim(st, sim, tx, ty)
                        } else {
                            crate::engine::ai::on_recovery_terrain_sim(st, sim, au.x as usize, au.y as usize)
                        };
                        if scarce_rec && a_on_rec && !a_danger && a_ratio >= (if a_vip { 0.68 } else { 0.36 }) {
                            continue;
                        }
                        if is_farm && !a_danger && (scarce_rec || (a_ratio >= 0.45 && (!ctx.all_rec_coords.is_empty() || ctx.has_heal_tactic))) {
                            continue;
                        }
                        if (is_supply || is_band || o.cls == CLASS_SORCERER) && !a_danger && a_ratio >= 0.50 && ctx.has_heal_tactic {
                            continue;
                        }
                        let thresh = if scarce_rec {
                            if a_vip { 0.78 } else { 0.44 }
                        } else if a_vip {
                            0.80
                        } else if is_regroup {
                            0.62
                        } else {
                            0.54
                        };
                        let need_hp = (spec.kind & 1) != 0 && (a_ratio < thresh || (a_danger && a_ratio < (if a_vip { 0.88 } else { 0.80 })));
                        let need_m = (spec.kind & 2) != 0 && ((au.flags & unit_flag::CONFUSED) != 0 || au.morale < 45);
                        if !need_hp && !need_m {
                            continue;
                        }
                        let heal_fit = if need_hp {
                            (spec.base_hp as f32).min(a_missing) * 0.45
                        } else {
                            450.0
                        };
                        let urg = (if a_vip { 3_100.0 } else { 1_250.0 }) * (1.0 - a_ratio)
                            + (if a_ratio < 0.48 { 2_100.0 } else { 0.0 })
                            + (if a_danger && need_hp { if a_vip { 4_200.0 } else { 1_650.0 } } else { 0.0 })
                            + heal_fit;
                        let sc = pos_sc + act_prog_bonus + urg;
                        offer(ScoredAction {
                            action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Item, id: idx, target: aslot },
                            score: sc,
                            cat_score: sc,
                            expected_exp: 0,
                            kills: false,
                            category: 4,
                        });
                    }
                }
            }
        }
        if !book_items.is_empty() && (!is_escape || (!lethal && (!can_exit || (attackers == 0 && prog >= 1)))) {
            let mut seen_books = [false; 256];
            for &(idx, id) in &book_items {
                if seen_books[id as usize] {
                    continue;
                }
                seen_books[id as usize] = true;
                let elem = 2 - (id - 0x22) / 3;
                let p = (id - 0x22) % 3;
                if elem == 0 && WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN {
                    continue;
                }
                let nf = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    let eu = &sim.units[es as usize];
                    let eo = sim.officer_of(es);
                    if !tactic_terrain_ok(elem, sim.terrain_at(st, eu.x as usize, eu.y as usize)) {
                        continue;
                    }
                    let protected_defect = ctx.rem_turns > 1
                        && inp.duels.iter().any(|d| {
                            (d.is_defect || d.is_map_unlock || (is_special_win && d.ends_battle && ctx.rem_turns > 3))
                                && d.enemy_slot == es
                                && sim.units[d.ally_slot as usize].status == status::FIELD
                        });
                    if protected_defect {
                        continue;
                    }
                    let boss_blocking_sole_exit = inp.escape_coords.len() == 1
                        && eu.x == inp.escape_coords[0].0
                        && eu.y == inp.escape_coords[0].1;
                    let boss_threatens_crit_vip = uctx.vip_hp_ratio < 0.45 && uctx.vip_threateners.contains(&es);
                    let spare_boss_for_exit = !is_boss_strike
                        && inp.exit_bonus_exp > inp.combat_bonus_exp
                        && ctx.escape_reachable
                        && !inp.escape_coords.is_empty()
                        && !inp.rout_victory_only
                        && es == ctx.boss_slot
                        && !boss_blocking_sole_exit
                        && !boss_threatens_crit_vip
                        && live_rem_turns > 3;
                    let est_bk_max = (((p as i32) * 4 + elem as i32 + 2) * 100
                        - (eo.level as i32 * eo.intel as i32) / 50
                        - eo.intel as i32)
                        .max(60)
                        + 35;
                    if spare_boss_for_exit && (eo.hp as i32) - est_bk_max < 240 {
                        continue;
                    }
                    let duel_kill_protected = ctx.rem_turns >= 4
                        && !is_boss_strike
                        && !is_escape
                        && !ctx.pace_tight
                        && alive_enemies.len() <= 3
                        && ctx.nearby_charging_enemies <= 2
                        && uctx.vip_hp_ratio >= 0.72
                        && (eo.hp as i32) <= est_bk_max
                        && inp.duels.iter().any(|d| {
                            if !d.gives_duel_exp || d.enemy_slot != es || d.ally_slot == slot {
                                return false;
                            }
                            if d.ends_battle && inp.exit_bonus_exp > inp.combat_bonus_exp {
                                return false;
                            }
                            let du = &sim.units[d.ally_slot as usize];
                            if du.status != status::FIELD {
                                return false;
                            }
                            let doff = sim.officer_of(d.ally_slot);
                            let d_hp_ok = (doff.hp as u32) * 100 >= (max_hp(doff).max(1) as u32) * 45;
                            let max_d = if d.ends_battle && alive_enemies.len() <= 2 { 8 } else { 5 };
                            d_hp_ok && manhattan(du.x as usize, du.y as usize, eu.x as usize, eu.y as usize) <= max_d
                        });
                    if duel_kill_protected {
                        continue;
                    }
                    let protected_sb = spare_sb && crate::planner::farm::should_protect_sandbag_now(inp, sim, ctx, es, eff_sb);
                    if protected_sb
                        && (eo.hp < 450
                            || (is_farm && !crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize)))
                    {
                        continue;
                    }
                    let max_foe_lv = alive_enemies.iter().map(|&e| sim.officer_of(e).level).max().unwrap_or(eo.level);
                    if eo.hp > 260 && max_foe_lv >= o.level.saturating_add(3) && eo.level.saturating_add(2) <= max_foe_lv {
                        continue;
                    }
                    let raw_exp = combat_exp(true, o.level, eo.level, false, es) as i32;
                    let vip_book_bonus = if vip && attackers == 0 { 520.0 } else { 0.0 };
                    let sc = pos_sc + vip_pos_adj + act_prog_bonus + (raw_exp as f32) * 22.0 * w_exp + vip_book_bonus + if is_farm { 600.0 } else { 260.0 };
                    offer(ScoredAction {
                        action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Item, id: idx, target: es },
                        score: sc,
                        cat_score: sc,
                        expected_exp: raw_exp,
                        kills: false,
                        category: 3,
                    });
                }
            }
        }
    }

    let mut out = Vec::with_capacity(max_k.max(14));
    for opt in best_by_cat.iter().flatten() {
        if !out.iter().any(|x: &ScoredAction| x.action == opt.action) {
            out.push(*opt);
        }
    }
    if let Some(vh) = best_vip_heal {
        if !out.iter().any(|x| x.action == vh.action) {
            out.push(vh);
        }
    }
    if let Some(sa) = second_attack {
        if !out.iter().any(|x| x.action == sa.action) {
            out.push(sa);
        }
    }
    if let Some(stac) = second_tactic {
        if !out.iter().any(|x| x.action == stac.action) {
            out.push(stac);
        }
    }
    out.sort_by(|a, b| b.score.total_cmp(&a.score));
    // For VIP when max_k > 4 (Coordinate Ascent), guarantee all 4 directional quadrants are preserved!
    if vip && max_k > 4 {
        let mut q_added = Vec::new();
        for opt in vip_quad_safe.iter().flatten() {
            if !out.iter().any(|x| x.action == opt.action) {
                q_added.push(*opt);
            }
        }
        out.truncate(max_k.saturating_sub(q_added.len()));
        out.extend(q_added);
    } else {
        out.truncate(max_k);
    }
    out
}

/// Classifies an alive enemy's defeat-triggered scenario script (`az.x1 == 255`):
/// - `+1`: defeating this unit halves enemy HP or morale (`(effect_flags & 0x60) != 0`), e.g. formation weak-point!
/// - `-1`: defeating this unit triggers a massive ambush/wakeup while an alive `+1` weak-point still exists in the same group!
/// - `0`: neutral (or group transition already fired because any `leavesGroup` member already left the field).
pub fn defeat_trigger_kind(inp: &PlannerInput, sim: &SimState, es: u8) -> i8 {
    let st = &inp.st;
    let has_ben = inp.ambushes.iter().any(|az| az.x1 == 255 && (az.effect_flags & 0x60) != 0);
    if !has_ben {
        return 0;
    }
    let real_id_of = |slot: u8| -> u16 {
        let oid = sim.units[slot as usize].officer as usize;
        if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 }
    };
    let mut ben_alive = false;
    for az in &inp.ambushes {
        if az.x1 != 255 {
            continue;
        }
        let alive = (PLAYER_SLOTS..UNIT_SLOTS).any(|s| {
            sim.units[s].status == status::FIELD && real_id_of(s as u8) == az.officer
        });
        if (az.effect_flags & 0x80) != 0 && !alive {
            return 0; // A LEAVE_GROUP guard already fell -> group transition already fired!
        }
        if alive && (az.effect_flags & 0x60) != 0 {
            ben_alive = true;
        }
    }
    if !ben_alive {
        return 0;
    }
    let my_id = real_id_of(es);
    for az in &inp.ambushes {
        if az.x1 == 255 && az.officer == my_id {
            if (az.effect_flags & 0x60) != 0 {
                return 1;
            }
            if az.spawn_count >= 4 || az.wakeups.len() >= 8 {
                return -1;
            }
        }
    }
    0
}

/// Picks the best shared focus-fire enemy slot for coordinated burst kills!
pub fn pick_focus_target(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    our_slots: &[u8],
    vip_threateners: &[u8],
    style: PolicyStyle,
) -> u8 {
    if style == PolicyStyle::BossStrike && ctx.boss_slot != NONE && sim.units[ctx.boss_slot as usize].status == status::FIELD {
        return ctx.boss_slot;
    }
    let is_farm = style == PolicyStyle::SafeFarm;
    let st = &inp.st;
    let mut best_slot = NONE;
    let mut best_sc = -1e9f32;
    for es in PLAYER_SLOTS..UNIT_SLOTS {
        let eu = &sim.units[es];
        if eu.status != status::FIELD {
            continue;
        }
        if is_farm && (es as u8 == ctx.sandbag_slot || (!inp.rout_victory_only && es as u8 == ctx.boss_slot)) {
            continue;
        }
        if inp.duels.iter().any(|d| {
            (d.is_defect || d.is_map_unlock)
                && d.enemy_slot == es as u8
                && sim.units[d.ally_slot as usize].status == status::FIELD
        }) {
            continue;
        }
        let eo = sim.officer_of(es as u8);
        let e_def = defence_power(eo, eu.morale, &st.items);
        let e_terr = sim.terrain_at(st, eu.x as usize, eu.y as usize);
        let mut nearby_ours = 0i32;
        let mut min_d = 99usize;
        let mut sum_reach_dmg = 0i32;
        for &os in our_slots {
            let ou = &sim.units[os as usize];
            if ou.status != status::FIELD || (ou.flags & unit_flag::ACTED) != 0 {
                continue;
            }
            let d = manhattan(ou.x as usize, ou.y as usize, eu.x as usize, eu.y as usize);
            if d < min_d {
                min_d = d;
            }
            let oo = sim.officer_of(os);
            let r = (move_points(oo, &st.items) as usize) + if CLASS_RANGE[oo.cls as usize] >= 2 { 2 } else { 1 };
            if d <= r && !ctx.is_vip(os) && oo.cls != CLASS_BAND && oo.cls != CLASS_SUPPLY {
                nearby_ours += 1;
                if CLASS_RANGE[oo.cls as usize] != NONE {
                    let atk = attack_power(oo, ou.morale, &st.items);
                    sum_reach_dmg += physical_damage(atk, e_def, oo.cls, eo.cls, e_terr, eo.hp, false) as i32;
                }
            } else if d <= 6 {
                nearby_ours += 1;
            }
        }
        let dt_k = defeat_trigger_kind(inp, sim, es as u8);
        if min_d > 7 && dt_k <= 0 {
            continue;
        }
        let mhp = max_hp(eo).max(1) as f32;
        let missing_r = 1.0 - (eo.hp as f32) / mhp;
        let killable_this_turn = sum_reach_dmg >= (eo.hp as i32);
        let mut sc = missing_r * 1_600.0 + (nearby_ours as f32) * 260.0 - (min_d as f32) * 140.0 - (eo.hp as f32) * 0.25;
        if dt_k > 0 {
            sc += 4_800.0;
        } else if dt_k < 0 {
            sc -= 5_200.0;
        }
        if killable_this_turn && (eu.flags & unit_flag::CONFUSED) == 0 {
            sc += if eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT { 2_250.0 } else { 1_450.0 };
        }
        if vip_threateners.contains(&(es as u8)) {
            sc += 1_300.0;
        }
        if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == CLASS_SORCERER {
            sc += 350.0;
        }
        if (eu.flags & unit_flag::CONFUSED) != 0 {
            sc -= 400.0;
        }
        if sc > best_sc {
            best_sc = sc;
            best_slot = es as u8;
        }
    }
    best_slot
}

/// Computes VIP rear-guard anchor: 2.2 tiles BEHIND the 3 nearest healthy non-support bodyguards,
/// offset away from the nearest 4 enemies and clamped strictly inside map edges (never a corner trap!).
pub fn compute_vip_rear_anchor(
    st: &StaticData,
    sim: &SimState,
    ctx: &BattleCtx,
    tm: &ThreatMap,
    our_slots: &[u8],
    enemy_slots: &[u8],
) -> Option<(usize, usize)> {
    let lu = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        &sim.units[ctx.leader_slot as usize]
    } else {
        return None;
    };
    let mut guards: Vec<(bool, usize, usize, usize)> = Vec::new();
    for &s in our_slots {
        if ctx.is_vip(s) || sim.units[s as usize].status != status::FIELD {
            continue;
        }
        let o = sim.officer_of(s);
        if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY {
            continue;
        }
        let u = &sim.units[s as usize];
        let healthy = (o.hp as u32) * 100 >= (max_hp(o).max(1) as u32) * 45;
        let d = manhattan(lu.x as usize, lu.y as usize, u.x as usize, u.y as usize);
        guards.push((healthy, d, u.x as usize, u.y as usize));
    }
    if guards.is_empty() {
        return None;
    }
    guards.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    let near: Vec<_> = guards.iter().copied().filter(|g| g.1 <= 8).take(3).collect();
    let chosen = if !near.is_empty() { near } else { guards.into_iter().take(2).collect() };
    let n = chosen.len() as f32;
    let cx_raw = chosen.iter().map(|g| g.2 as f32).sum::<f32>() / n;
    let cy_raw = chosen.iter().map(|g| g.3 as f32).sum::<f32>() / n;
    let base_x = cx_raw.round().clamp(0.0, (st.width.saturating_sub(1)) as f32) as usize;
    let base_y = cy_raw.round().clamp(0.0, (st.height.saturating_sub(1)) as f32) as usize;
    let mut cx = base_x;
    let mut cy = base_y;

    let mut near_foes: Vec<(usize, f32, f32)> = enemy_slots
        .iter()
        .filter(|&&es| sim.units[es as usize].status == status::FIELD)
        .map(|&es| {
            let eu = &sim.units[es as usize];
            (manhattan(base_x, base_y, eu.x as usize, eu.y as usize), eu.x as f32, eu.y as f32)
        })
        .collect();
    near_foes.sort_by_key(|x| x.0);
    near_foes.truncate(4);
    if let Some(&(min_fd, _, _)) = near_foes.first() {
        if min_fd <= 9 {
            let fn_cnt = near_foes.len() as f32;
            let ex = near_foes.iter().map(|f| f.1).sum::<f32>() / fn_cnt;
            let ey = near_foes.iter().map(|f| f.2).sum::<f32>() / fn_cnt;
            let dx = cx_raw - ex;
            let dy = cy_raw - ey;
            let len = (dx * dx + dy * dy).sqrt();
            if len > 0.25 {
                let max_x = st.width.saturating_sub(2).max(1) as f32;
                let max_y = st.height.saturating_sub(2).max(1) as f32;
                let cand_x = (cx_raw + (dx / len) * 2.0).round().clamp(1.0, max_x) as usize;
                let cand_y = (cy_raw + (dy / len) * 2.0).round().clamp(1.0, max_y) as usize;
                // Only accept rear offset if it does NOT walk into a rear enemy flank!
                if tm.cell_enemy_count[cand_y * st.width + cand_x] <= tm.cell_enemy_count[base_y * st.width + base_x] {
                    cx = cand_x;
                    cy = cand_y;
                }
            }
        }
    }
    Some((cx, cy))
}

/// Returns untriggered `MAP_CHIP` gate/drawbridge switch coordinates whenever the enemy boss is
/// mathematically unreachable behind a closed wall/river (`dist == 0xffff` on real terrain).
pub fn locked_gate_switch_goals(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    triggered_switch_mask: u32,
) -> Option<Vec<(usize, usize)>> {
    if ctx.all_switch_mask == 0 || (triggered_switch_mask & ctx.all_switch_mask) == ctx.all_switch_mask {
        return None;
    }
    if inp.rout_victory_only || ctx.boss_slot == NONE || ctx.leader_slot == NONE {
        return None;
    }
    let bu = &sim.units[ctx.boss_slot as usize];
    let lu = &sim.units[ctx.leader_slot as usize];
    if bu.status != status::FIELD || lu.status != status::FIELD {
        return None;
    }
    let mut sw_goals: Vec<(usize, usize)> = Vec::new();
    for (ti, tr) in inp.treasures.iter().enumerate() {
        if !tr.is_switch || tr.is_victory_switch || tr.map_chips.is_empty() {
            continue;
        }
        if ti < 32 && ((triggered_switch_mask >> ti) & 1) != 0 {
            continue;
        }
        let pt = (tr.x as usize, tr.y as usize);
        if !sw_goals.contains(&pt) {
            sw_goals.push(pt);
        }
    }
    if sw_goals.is_empty() {
        return None;
    }
    let st = &inp.st;
    let lmt = sim.move_type_of(lu);
    let bmap = distance_map_to_with_overrides(
        st,
        &sim.terrain_overrides,
        &[(bu.x as usize, bu.y as usize)],
        lmt,
        false,
        None,
    );
    if bmap[lu.y as usize * st.width + lu.x as usize] == 0xffff {
        // Focus the SINGLE nearest locked gate switch so the whole army breaches together instead of splitting!
        sw_goals.sort_by_key(|&(gx, gy)| manhattan(lu.x as usize, lu.y as usize, gx, gy));
        sw_goals.truncate(1);
        Some(sw_goals)
    } else {
        None
    }
}

/// Shared per-unit special objective assignments (multi-checkpoint switches + dedicated SpecialWin duel runners).
pub struct SpecialAssignments {
    pub special_runner_mask: u16,
    pub switch_targets: [Option<(usize, usize)>; PLAYER_SLOTS],
    pub switch_is_victory: [bool; PLAYER_SLOTS],
    pub switch_dists: [Option<Vec<u16>>; PLAYER_SLOTS],
    pub special_goals: Vec<(usize, usize)>,
}

/// Computes 1-to-1 greedy multi-switch runner assignments (with ambush-avoiding Dijkstra!)
/// AND dedicated non-VIP / VIP-only SpecialWin duel runner selection (100% general, zero hardcoding!).
pub fn compute_special_assignments(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    tm: &ThreatMap,
    style: PolicyStyle,
    our_slots: &[u8],
    triggered_switch_mask: u32,
) -> SpecialAssignments {
    let st = &inp.st;
    let w = st.width;
    let mut special_runner_mask = 0u16;
    let mut switch_targets: [Option<(usize, usize)>; PLAYER_SLOTS] = [None; PLAYER_SLOTS];
    let mut switch_is_victory = [false; PLAYER_SLOTS];
    let mut switch_dists: [Option<Vec<u16>>; PLAYER_SLOTS] = core::array::from_fn(|_| None);
    let mut assigned_mask = 0u16;

    // 1) Multi-Switch / Multi-Checkpoint Greedy 1-to-1 Runner Assignment (e.g. Gong'an 4 villages, castle gates, drawbridges!)
    // For non-victory gate switches (map_chips), skip once ANY gate has already opened a path to the boss,
    // and focus the single nearest gate switch when locked so we never split our squad or chase far-side switches!
    let locked_gate = locked_gate_switch_goals(inp, sim, ctx, triggered_switch_mask);
    let mut switches: Vec<(usize, usize, usize, u16, bool)> = Vec::new();
    for (ti, tr) in inp.treasures.iter().enumerate() {
        if !tr.is_switch {
            continue;
        }
        if ti < 32 && ((triggered_switch_mask >> ti) & 1) != 0 {
            continue;
        }
        if !tr.is_victory_switch && !tr.map_chips.is_empty() && !inp.rout_victory_only && ctx.boss_slot != NONE {
            match locked_gate.as_ref() {
                None => continue,
                Some(lg) if !lg.contains(&(tr.x as usize, tr.y as usize)) => continue,
                _ => {}
            }
        }
        switches.push((ti, tr.x as usize, tr.y as usize, tr.who_officer, tr.is_victory_switch));
    }
    switches.sort_by_key(|x| !x.4); // victory switches first!
    for &(_ti, swx, swy, who_officer, is_vic) in switches.iter().take(6) {
        let mut best_slot = NONE;
        let mut best_cost = i32::MAX;
        for &s in our_slots {
            if ((assigned_mask >> s) & 1) != 0 {
                continue;
            }
            let u = &sim.units[s as usize];
            if u.status != status::FIELD {
                continue;
            }
            let oid = u.officer as usize;
            let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
            if who_officer != NONE_U16 && who_officer != my_id {
                continue;
            }
            if who_officer == NONE_U16 && ctx.is_vip(s) {
                continue;
            }
            let o = sim.officer_of(s);
            let mp = (move_points(o, &st.items) as i32).max(2);
            let d = manhattan(u.x as usize, u.y as usize, swx, swy) as i32;
            let supp_pen = if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY { 45 } else { 0 };
            let c = (d * 10) / mp + supp_pen;
            if c < best_cost {
                best_cost = c;
                best_slot = s;
            }
        }
        if best_slot != NONE {
            assigned_mask |= 1u16 << best_slot;
            switch_targets[best_slot as usize] = Some((swx, swy));
            switch_is_victory[best_slot as usize] = is_vic;
            let mt = sim.move_type_of(&sim.units[best_slot as usize]);
            let sw_in_ambush = swy * w + swx < ctx.ambush_cells.len() && ctx.ambush_cells[swy * w + swx];
            let avoid = if ctx.has_area_ambushes && !sw_in_ambush {
                Some(build_ambush_avoid_cost(st, &ctx.ambush_cells, tm, &[(swx, swy)]))
            } else {
                None
            };
            let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &[(swx, swy)], mt, false, avoid.as_deref());
            let bu = &sim.units[best_slot as usize];
            if m[bu.y as usize * w + bu.x as usize] == 0xffff {
                m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &[(swx, swy)], mt, true, None);
            }
            switch_dists[best_slot as usize] = Some(m);
            if style == PolicyStyle::SpecialWin {
                special_runner_mask |= 1u16 << best_slot;
            }
        }
    }

    // 2) Dedicated SpecialWin Duel / Map-Unlock / Instant-Victory Runner Assignment!
    let mut special_goals: Vec<(usize, usize)> = Vec::new();
    if style == PolicyStyle::SpecialWin {
        for pass in 0..3u8 {
            let mut matching_duels: Vec<&DuelInfo> = Vec::new();
            for d in &inp.duels {
                if sim.units[d.ally_slot as usize].status != status::FIELD
                    || sim.units[d.enemy_slot as usize].status != status::FIELD
                {
                    continue;
                }
                if !our_slots.contains(&d.ally_slot) {
                    continue;
                }
                let ok = match pass {
                    0 => d.ends_battle,
                    1 => d.is_map_unlock,
                    _ => d.is_defect,
                };
                if ok {
                    matching_duels.push(d);
                }
            }
            if matching_duels.is_empty() {
                continue;
            }
            // For multi-target map_unlock (e.g. 3 sequential unlock duels), focus the SINGLE NEAREST target first!
            if pass == 1 && matching_duels.len() > 1 {
                let mut best_es = matching_duels[0].enemy_slot;
                let mut best_d = usize::MAX;
                for d in &matching_duels {
                    let au = &sim.units[d.ally_slot as usize];
                    let eu = &sim.units[d.enemy_slot as usize];
                    let dist = manhattan(au.x as usize, au.y as usize, eu.x as usize, eu.y as usize);
                    if dist < best_d {
                        best_d = dist;
                        best_es = d.enemy_slot;
                    }
                }
                matching_duels.retain(|d| d.enemy_slot == best_es);
            }
            for d in &matching_duels {
                let eu = &sim.units[d.enemy_slot as usize];
                let pt = (eu.x as usize, eu.y as usize);
                if !special_goals.contains(&pt) {
                    special_goals.push(pt);
                }
            }
            // Prefer fastest/tankiest NON-VIP runners when non-VIP allies are eligible (e.g. wildcard 0x400)!
            // NEVER rush VIP into lethal enemies when non-VIP cavalry/martial artists can win in 3 turns!
            let mut nonvip_runners: Vec<(i32, u8)> = Vec::new();
            let mut vip_eligible = false;
            for d in &matching_duels {
                let s = d.ally_slot;
                if ctx.is_vip(s) {
                    vip_eligible = true;
                    continue;
                }
                if nonvip_runners.iter().any(|x| x.1 == s) {
                    continue;
                }
                let u = &sim.units[s as usize];
                let o = sim.officer_of(s);
                let eu = &sim.units[d.enemy_slot as usize];
                let mp = (move_points(o, &st.items) as i32).max(2);
                let dist = manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) as i32;
                let supp_pen = if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY { 80 } else { 0 };
                let hp_bonus = (o.hp as i32) / 120;
                let rank = (dist * 12) / mp + supp_pen - hp_bonus;
                nonvip_runners.push((rank, s));
            }
            if !nonvip_runners.is_empty() {
                nonvip_runners.sort_by_key(|x| x.0);
                for &(_, s) in nonvip_runners.iter().take(3) {
                    special_runner_mask |= 1u16 << s;
                }
            } else if vip_eligible {
                for d in &matching_duels {
                    if ctx.is_vip(d.ally_slot) {
                        special_runner_mask |= 1u16 << d.ally_slot;
                    }
                }
            }
            break;
        }
        if special_goals.is_empty() {
            let mut guarded: Vec<(usize, usize)> = Vec::new();
            let mut all_sw: Vec<(usize, usize)> = Vec::new();
            for &pt in switch_targets.iter().flatten() {
                if !all_sw.contains(&pt) {
                    all_sw.push(pt);
                }
                let is_guarded = (PLAYER_SLOTS..UNIT_SLOTS).any(|es| {
                    let eu = &sim.units[es];
                    eu.status == status::FIELD && manhattan(eu.x as usize, eu.y as usize, pt.0, pt.1) <= 2
                });
                if is_guarded && !guarded.contains(&pt) {
                    guarded.push(pt);
                }
            }
            special_goals = if !guarded.is_empty() { guarded } else { all_sw };
        }
    }

    SpecialAssignments {
        special_runner_mask,
        switch_targets,
        switch_is_victory,
        switch_dists,
        special_goals,
    }
}

/// Builds a fast, clean sequential seed team plan for a given `PolicyStyle` (flank_escape=true by default).
pub fn generate_seed_plan(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
) -> Vec<DirectAction> {
    generate_seed_plan_with_state(inp, base_sim, ctx, style, sc_buf, true, 0)
}

/// Builds a sequential seed team plan with selectable ESCAPE/SpecialWin corridor mode (`flank_escape = true`
/// uses threat-flanking Dijkstra; `false` uses raw shortest-path Direct Sprint Dijkstra).
pub fn generate_seed_plan_with_escape(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
) -> Vec<DirectAction> {
    generate_seed_plan_with_state(inp, base_sim, ctx, style, sc_buf, flank_escape, 0)
}

/// Full-state seed plan generator honoring already-triggered multi-checkpoint switches (`triggered_switch_mask`).
pub fn generate_seed_plan_with_state(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
    triggered_switch_mask: u32,
) -> Vec<DirectAction> {
    generate_seed_plan_with_opts(inp, base_sim, ctx, style, sc_buf, flank_escape, triggered_switch_mask, false)
}

/// Full-state seed plan generator with optional `spare_sandbag` protection.
#[allow(clippy::too_many_arguments)]
pub fn generate_seed_plan_with_opts(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
    triggered_switch_mask: u32,
    spare_sandbag: bool,
) -> Vec<DirectAction> {
    generate_seed_plan_full(inp, base_sim, ctx, style, sc_buf, flank_escape, 0, triggered_switch_mask, spare_sandbag)
}

/// Full-state seed plan generator supporting geometric Left/Right escape flank corridors (`esc_side = -1 / 0 / +1`)
/// and optional `spare_sandbag` protection.
#[allow(clippy::too_many_arguments)]
pub fn generate_seed_plan_full(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
    esc_side: i8,
    triggered_switch_mask: u32,
    spare_sandbag: bool,
) -> Vec<DirectAction> {
    generate_seed_plan_full_at_step(
        inp,
        base_sim,
        ctx,
        style,
        sc_buf,
        flank_escape,
        esc_side,
        triggered_switch_mask,
        spare_sandbag,
        0,
    )
}

/// Full-state seed plan generator at simulated playout turn offset `sim_turn_offset` (0 at root turn).
#[allow(clippy::too_many_arguments)]
pub fn generate_seed_plan_full_at_step(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
    esc_side: i8,
    triggered_switch_mask: u32,
    spare_sandbag: bool,
    sim_turn_offset: u16,
) -> Vec<DirectAction> {
    if esc_side == 12 {
        let live_rem = (ctx.rem_turns - (sim_turn_offset as i32)).max(1);
        return crate::planner::farm::generate_rec_shuttle_turn(inp, base_sim, ctx, live_rem, true);
    }
    let st = &inp.st;
    let mut sim = base_sim.clone();
    let our_slots = get_actable_ours(st, &sim);
    if our_slots.is_empty() {
        return Vec::new();
    }

    let enemy_slots = get_alive_enemies(&sim);
    let wake_mask = crate::planner::context::waking_now_mask(inp);
    let mut tm = crate::planner::context::compute_threat_map_with_wakeups(st, &sim, &enemy_slots, wake_mask);
    let spec = compute_special_assignments(inp, &sim, ctx, &tm, style, &our_slots, triggered_switch_mask);

    // Primary navigation goals
    let locked_sw = locked_gate_switch_goals(inp, &sim, ctx, triggered_switch_mask);
    let goals: Vec<(usize, usize)> = if style == PolicyStyle::Escape && !inp.escape_coords.is_empty() {
        inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
    } else if style == PolicyStyle::SpecialWin {
        if !spec.special_goals.is_empty() {
            spec.special_goals.clone()
        } else {
            enemy_slots
                .iter()
                .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
                .collect()
        }
    } else if style == PolicyStyle::SurviveHold {
        let mut hold_goals: Vec<(usize, usize)> = Vec::new();
        for ne in &inp.npc_exits {
            if (ne.slot as usize) < PLAYER_SLOTS && sim.units[ne.slot as usize].status == status::FIELD {
                let nu = &sim.units[ne.slot as usize];
                hold_goals.push((nu.x as usize, nu.y as usize));
            }
        }
        if hold_goals.is_empty()
            && ctx.leader_slot != NONE
            && sim.units[ctx.leader_slot as usize].status == status::FIELD
        {
            let lu = &sim.units[ctx.leader_slot as usize];
            hold_goals.push((lu.x as usize, lu.y as usize));
        }
        hold_goals
    } else if style == PolicyStyle::RegroupVip
        && ctx.leader_slot != NONE
        && sim.units[ctx.leader_slot as usize].status == status::FIELD
    {
        let lu = &sim.units[ctx.leader_slot as usize];
        vec![(lu.x as usize, lu.y as usize)]
    } else if esc_side == 11 && !our_slots.is_empty() {
        // TacticBurn: cluster tightly around live Band units (+MP/turn aura!);
        // when no Band is deployed, hold position (empty goals) so SpecialWin/combat units never retreat backward!
        let bands: Vec<(usize, usize)> = our_slots
            .iter()
            .copied()
            .filter(|&os| sim.officer_of(os).cls == CLASS_BAND)
            .map(|os| (sim.units[os as usize].x as usize, sim.units[os as usize].y as usize))
            .collect();
        bands
    } else if esc_side == 10 && !our_slots.is_empty() {
        // FortressHold: anchor on closest safe recovery tiles (or highest-DEF forest/mountain tiles) near squad centroid!
        let ocx = (our_slots.iter().map(|&s| sim.units[s as usize].x as usize).sum::<usize>()) / our_slots.len();
        let ocy = (our_slots.iter().map(|&s| sim.units[s as usize].y as usize).sum::<usize>()) / our_slots.len();
        let mut rec_near: Vec<(usize, usize, usize)> = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(rx, ry)| tm.cell_enemy_count[ry * st.width + rx] <= 1 && !ctx.ambush_cells[ry * st.width + rx])
            .map(|(rx, ry)| (manhattan(ocx, ocy, rx, ry), rx, ry))
            .filter(|&(d, _, _)| d <= 10)
            .collect();
        rec_near.sort_by_key(|&(d, _, _)| d);
        if !rec_near.is_empty() {
            rec_near.into_iter().take(4).map(|(_, x, y)| (x, y)).collect()
        } else {
            let mut def_tiles: Vec<(i32, usize, usize)> = Vec::new();
            let y0 = ocy.saturating_sub(7);
            let y1 = (ocy + 7).min(st.height.saturating_sub(1));
            let x0 = ocx.saturating_sub(7);
            let x1 = (ocx + 7).min(st.width.saturating_sub(1));
            for y in y0..=y1 {
                for x in x0..=x1 {
                    let td = terrain_defence(sim.terrain_at(st, x, y)) as i32;
                    if td >= 15 && move_cost(0, sim.terrain_at(st, x, y)) < 100 && !ctx.ambush_cells[y * st.width + x] {
                        let d = manhattan(ocx, ocy, x, y) as i32;
                        let ec = tm.cell_enemy_count[y * st.width + x] as i32;
                        def_tiles.push((td * 4 - d * 3 - ec * 12, x, y));
                    }
                }
            }
            def_tiles.sort_by(|a, b| b.0.cmp(&a.0));
            if !def_tiles.is_empty() {
                def_tiles.into_iter().take(6).map(|(_, x, y)| (x, y)).collect()
            } else {
                vec![(ocx, ocy)]
            }
        }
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
    } else if let Some(ref swg) = locked_sw {
        swg.clone()
    } else if (style == PolicyStyle::BossStrike || esc_side == 8)
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
    {
        let bu = &sim.units[ctx.boss_slot as usize];
        vec![(bu.x as usize, bu.y as usize)]
    } else if enemy_slots.is_empty() && ctx.has_area_ambushes {
        let mut cells = Vec::new();
        for az in &inp.ambushes {
            if az.x1 == 255 {
                continue;
            }
            for y in (az.y1 as usize)..=(az.y2 as usize).min(st.height.saturating_sub(1)) {
                for x in (az.x1 as usize)..=(az.x2 as usize).min(st.width.saturating_sub(1)) {
                    cells.push((x, y));
                }
            }
        }
        cells
    } else if style == PolicyStyle::SafeFarm || spare_sandbag {
        let boss_ready = !inp.rout_victory_only
            && ctx.boss_slot != NONE
            && sim.units[ctx.boss_slot as usize].status == status::FIELD
            && our_slots.iter().any(|&os| {
                manhattan(
                    sim.units[os as usize].x as usize,
                    sim.units[os as usize].y as usize,
                    sim.units[ctx.boss_slot as usize].x as usize,
                    sim.units[ctx.boss_slot as usize].y as usize,
                ) <= 7
            });
        let eff_sb_g = crate::planner::farm::effective_sandbag_slot(inp, &sim, ctx);
        let non_prot: Vec<(usize, usize)> = enemy_slots
            .iter()
            .filter(|&&es| {
                if crate::planner::farm::should_protect_sandbag_now(inp, &sim, ctx, es, eff_sb_g) {
                    return false;
                }
                if style == PolicyStyle::SafeFarm && boss_ready && (!flank_escape || ctx.rem_turns <= ctx.finish_buffer + 12) {
                    let eu = &sim.units[es as usize];
                    let is_mobile = eu.mode == ai_mode::MOVE_TO || eu.mode == ai_mode::ATTACK_NEAREST;
                    if is_mobile {
                        return our_slots.iter().any(|&os| {
                            manhattan(
                                sim.units[os as usize].x as usize,
                                sim.units[os as usize].y as usize,
                                eu.x as usize,
                                eu.y as usize,
                            ) <= 12
                        });
                    }
                    let bu = &sim.units[ctx.boss_slot as usize];
                    return manhattan(bu.x as usize, bu.y as usize, eu.x as usize, eu.y as usize) <= 5;
                }
                true
            })
            .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
            .collect();
        if !non_prot.is_empty() {
            non_prot
        } else if style == PolicyStyle::SafeFarm
            && flank_escape
            && ctx.sandbag_slot != NONE
            && ctx.sandbag_slot != ctx.boss_slot
            && sim.units[ctx.sandbag_slot as usize].status == status::FIELD
        {
            let sbu = &sim.units[ctx.sandbag_slot as usize];
            vec![(sbu.x as usize, sbu.y as usize)]
        } else if boss_ready {
            let bu = &sim.units[ctx.boss_slot as usize];
            let mut g = vec![(bu.x as usize, bu.y as usize)];
            if ctx.sandbag_slot != NONE
                && ctx.sandbag_slot != ctx.boss_slot
                && sim.units[ctx.sandbag_slot as usize].status == status::FIELD
            {
                let sbu = &sim.units[ctx.sandbag_slot as usize];
                if our_slots.iter().any(|&os| {
                    manhattan(
                        sim.units[os as usize].x as usize,
                        sim.units[os as usize].y as usize,
                        sbu.x as usize,
                        sbu.y as usize,
                    ) <= 7
                }) {
                    g.push((sbu.x as usize, sbu.y as usize));
                }
            }
            g
        } else if ctx.sandbag_slot != NONE && sim.units[ctx.sandbag_slot as usize].status == status::FIELD {
            let sbu = &sim.units[ctx.sandbag_slot as usize];
            vec![(sbu.x as usize, sbu.y as usize)]
        } else {
            enemy_slots
                .iter()
                .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
                .collect()
        }
    } else if esc_side.abs() == 1
        && matches!(style, PolicyStyle::Phalanx | PolicyStyle::Assault)
        && enemy_slots.len() >= 4
        && !our_slots.is_empty()
    {
        // Geometric Half-Plane Defeat-in-Detail (Left vs Right Wing Concentration):
        // Concentrates the entire squad on one enemy wing at a time instead of splitting across pincers!
        let ocx = our_slots.iter().map(|&s| sim.units[s as usize].x as f32).sum::<f32>() / (our_slots.len() as f32);
        let ocy = our_slots.iter().map(|&s| sim.units[s as usize].y as f32).sum::<f32>() / (our_slots.len() as f32);
        let ecx = enemy_slots.iter().map(|&s| sim.units[s as usize].x as f32).sum::<f32>() / (enemy_slots.len() as f32);
        let ecy = enemy_slots.iter().map(|&s| sim.units[s as usize].y as f32).sum::<f32>() / (enemy_slots.len() as f32);
        let mut ax = ecx - ocx;
        let mut ay = ecy - ocy;
        if ax * ax + ay * ay < 1.0 {
            ax = 1.0;
            ay = 0.0;
        }
        let nx = -ay;
        let ny = ax;
        let mut ranked: Vec<(f32, usize, usize)> = enemy_slots
            .iter()
            .map(|&es| {
                let eu = &sim.units[es as usize];
                let proj = ((eu.x as f32 - ecx) * nx + (eu.y as f32 - ecy) * ny) * (esc_side as f32);
                (proj, eu.x as usize, eu.y as usize)
            })
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
        let take_n = (ranked.len() / 2).clamp(2, 5);
        ranked.into_iter().take(take_n).map(|(_, x, y)| (x, y)).collect()
    } else {
        let weak_goals: Vec<(usize, usize)> = enemy_slots
            .iter()
            .copied()
            .filter(|&es| defeat_trigger_kind(inp, &sim, es) > 0)
            .map(|es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
            .collect();
        if !weak_goals.is_empty() {
            weak_goals
        } else {
            enemy_slots
                .iter()
                .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
                .collect()
        }
    };

    let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    let mut rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    let want_rec_maps = style == PolicyStyle::RegroupHeal
        || style == PolicyStyle::SurviveHold
        || style == PolicyStyle::SpecialWin
        || ctx.total_team_hp_items <= 2;
    let safe_rec: Vec<(usize, usize)> = if want_rec_maps && !ctx.all_rec_coords.is_empty() {
        let mut r0: Vec<(usize, usize)> = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(rx, ry)| tm.cell_enemy_count[ry * st.width + rx] == 0 && !ctx.ambush_cells[ry * st.width + rx])
            .collect();
        if r0.is_empty() {
            r0 = ctx
                .all_rec_coords
                .iter()
                .copied()
                .filter(|&(rx, ry)| tm.cell_enemy_count[ry * st.width + rx] <= 1 && !ctx.ambush_cells[ry * st.width + rx])
                .collect();
        }
        if r0.is_empty() {
            r0 = ctx
                .all_rec_coords
                .iter()
                .copied()
                .filter(|&(rx, ry)| tm.cell_enemy_count[ry * st.width + rx] <= 1)
                .collect();
        }
        r0
    } else {
        Vec::new()
    };

    let exit_runner_slot = if !inp.any_ally_exit && !inp.escape_coords.is_empty() {
        our_slots
            .iter()
            .copied()
            .find(|&s| ctx.can_trigger_exit(inp, s))
            .unwrap_or(ctx.leader_slot)
    } else {
        ctx.leader_slot
    };

    // Threat-weighted corridor map for flanking ESCAPE / SpecialWin;
    // EscapeLeft/Right & SpecialWinLeft/Right bias smoothly onto Left/Right half-plane corridors;
    // EscapeDirect still routes cleanly around 4+ unit ambush boxes (zero enemy-threat detour)!
    let side_anchor_slot = if style == PolicyStyle::Escape { exit_runner_slot } else { ctx.leader_slot };
    let vip_escape_extra: Option<Vec<u8>> = if (esc_side.abs() == 1 || esc_side.abs() == 3)
        && (style == PolicyStyle::Escape || style == PolicyStyle::SpecialWin)
        && !goals.is_empty()
        && side_anchor_slot != NONE
        && sim.units[side_anchor_slot as usize].status == status::FIELD
    {
        let lu = &sim.units[side_anchor_slot as usize];
        Some(build_escape_side_cost(st, (lu.x as usize, lu.y as usize), &ctx.ambush_threat, &tm, &goals, esc_side.signum(), esc_side.abs() == 3))
    } else if flank_escape
        && (style == PolicyStyle::Escape || style == PolicyStyle::SpecialWin)
        && !goals.is_empty()
    {
        Some(build_escape_threat_cost(inp, &sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, ctx.total_team_hp_items == 0))
    } else if esc_side == 8 && !goals.is_empty() {
        Some(build_escape_threat_cost(inp, &sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, false))
    } else if !flank_escape && style == PolicyStyle::Escape && ctx.has_area_ambushes && !goals.is_empty() {
        Some(build_ambush_only_cost(st, &ctx.ambush_threat, &goals))
    } else {
        None
    };

    let vip_mt_opt = if style == PolicyStyle::Escape
        && !inp.any_ally_exit
        && exit_runner_slot != NONE
        && sim.units[exit_runner_slot as usize].status == status::FIELD
    {
        Some(sim.move_type_of(&sim.units[exit_runner_slot as usize]))
    } else {
        None
    };

    for &s in &our_slots {
        let mt = sim.move_type_of(&sim.units[s as usize]);
        if goal_maps[mt].is_none() && !goals.is_empty() {
            let sync_extra: Option<Vec<u8>> = if let Some(vmt) = vip_mt_opt {
                if mt != vmt {
                    let n = st.width * st.height;
                    let mut ex = vip_escape_extra.clone().unwrap_or_else(|| vec![0u8; n]);
                    for i in 0..n {
                        if move_cost(vmt, sim.terrain_idx(st, i)) >= 100 {
                            ex[i] = ex[i].saturating_add(16);
                        }
                    }
                    Some(ex)
                } else {
                    None
                }
            } else {
                None
            };
            let extra_ref = sync_extra.as_deref().or(vip_escape_extra.as_deref());
            let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goals, mt, false, extra_ref);
            let u = &sim.units[s as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goals, mt, true, None);
            }
            goal_maps[mt] = Some(m);
        }
        if want_rec_maps && rec_maps[mt].is_none() && !safe_rec.is_empty() {
            rec_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, &safe_rec, mt, false, None));
        }
    }

    // Pick tankiest healthy non-VIP frontliner as surgical baiter for BaitSafe
    let mut bait_slot = NONE;
    let mut best_tank = -1i32;
    for &s in &our_slots {
        if ctx.is_vip(s) {
            continue;
        }
        let o = sim.officer_of(s);
        if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY {
            continue;
        }
        let sc = (o.hp as i32) + defence_power(o, sim.units[s as usize].morale, &st.items) * 2;
        if sc > best_tank {
            best_tank = sc;
            bait_slot = s;
        }
    }

    // Escort rear-guard anchor & VIP frontline distance
    let mut vip_front_dist = 0xffffu16;
    for &s in &our_slots {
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
    let mut escort_center = compute_vip_rear_anchor(st, &sim, ctx, &tm, &our_slots, &enemy_slots);
    let vip_goal_map = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let vmt = sim.move_type_of(&sim.units[ctx.leader_slot as usize]);
        goal_maps[vmt].as_deref()
    } else {
        None
    };
    let role_plan = build_squad_role_plan(inp, &sim, ctx, &tm, style, &our_slots, &enemy_slots, vip_goal_map);

    let mut vip_pos = None;
    let mut vip_hp_ratio = 1.0f32;
    let mut vip_has_safe_kill = false;
    let mut vip_live_hp = 0u16;
    if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &sim.units[ctx.leader_slot as usize];
        let lo = sim.officer_of(ctx.leader_slot);
        vip_pos = Some((lu.x as usize, lu.y as usize));
        vip_live_hp = lo.hp;
        vip_hp_ratio = (lo.hp as f32) / (max_hp(lo).max(1) as f32);
        let l_atk = attack_power(lo, lu.morale, &st.items);
        let l_mp = move_points(lo, &st.items) as usize;
        if vip_hp_ratio >= 0.72 && style != PolicyStyle::Escape && style != PolicyStyle::RegroupHeal && style != PolicyStyle::SpecialWin {
            'vip_kill_chk: for &es in &enemy_slots {
                if (style == PolicyStyle::SafeFarm || spare_sandbag)
                    && (es == ctx.sandbag_slot || (!inp.rout_victory_only && es == ctx.boss_slot))
                {
                    continue;
                }
                if inp.duels.iter().any(|d| (d.is_defect || d.is_map_unlock) && d.enemy_slot == es && sim.units[d.ally_slot as usize].status == status::FIELD) {
                    continue;
                }
                let eu = &sim.units[es as usize];
                if manhattan(lu.x as usize, lu.y as usize, eu.x as usize, eu.y as usize) <= l_mp + 1 {
                    let eo = sim.officer_of(es);
                    let dmg = physical_damage(l_atk, defence_power(eo, eu.morale, &st.items), lo.cls, eo.cls, sim.terrain_at(st, eu.x as usize, eu.y as usize), eo.hp, false);
                    if dmg >= eo.hp {
                        for dir in 0..4usize {
                            if let Some((ax, ay)) = crate::engine::hex::neighbour(st, eu.x as usize, eu.y as usize, dir) {
                                let occ = sim.unit_at[ay * st.width + ax];
                                if (occ == NONE || occ == ctx.leader_slot)
                                    && manhattan(lu.x as usize, lu.y as usize, ax, ay) <= l_mp
                                    && estimate_cell_damage(st, &sim, &tm, ctx.leader_slot, ax, ay, es).2 == 0
                                {
                                    vip_has_safe_kill = true;
                                    break 'vip_kill_chk;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let (vip_esc_d, _vip_under_pressure) = if style == PolicyStyle::Escape
        && exit_runner_slot != NONE
        && sim.units[exit_runner_slot as usize].status == status::FIELD
    {
        let lu = &sim.units[exit_runner_slot as usize];
        let vx = lu.x as usize;
        let vy = lu.y as usize;
        let vd = ctx.escape_map.as_deref().map_or(0xffffu16, |em| em[vy * st.width + vx]);
        let mut choke = ctx.frontage.get(vy * st.width + vx).copied().unwrap_or(4) <= 2;
        if !choke && vd < 0xffff {
            if let Some(em) = ctx.escape_map.as_deref() {
                for dir in 0..4usize {
                    if let Some((nx, ny)) = neighbour(st, vx, vy, dir) {
                        let nidx = ny * st.width + nx;
                        if em[nidx] < vd && ctx.frontage.get(nidx).copied().unwrap_or(4) <= 2 {
                            choke = true;
                            break;
                        }
                    }
                }
            }
        }
        let close_foe = !choke
            && vd < 0xffff
            && ctx.escape_map.as_deref().map_or(false, |em| {
                enemy_slots.iter().any(|&es| {
                    let eu = &sim.units[es as usize];
                    eu.status == status::FIELD
                        && manhattan(vx, vy, eu.x as usize, eu.y as usize) <= 4
                        && em[eu.y as usize * st.width + eu.x as usize] <= vd.saturating_add(2)
                })
            });
        (vd, close_foe)
    } else {
        (0xffffu16, false)
    };
    let boss_ready_plan = !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
        && our_slots.iter().any(|&os| {
            manhattan(
                sim.units[os as usize].x as usize,
                sim.units[os as usize].y as usize,
                sim.units[ctx.boss_slot as usize].x as usize,
                sim.units[ctx.boss_slot as usize].y as usize,
            ) <= 7
        });
    let eff_sb_plan = if style == PolicyStyle::SafeFarm || spare_sandbag {
        crate::planner::farm::effective_sandbag_slot(inp, &sim, ctx)
    } else {
        ctx.sandbag_slot
    };
    let non_sb_foes_plan = enemy_slots
        .iter()
        .filter(|&&es| es != eff_sb_plan && !(!inp.rout_victory_only && es == ctx.boss_slot))
        .count();
    let local_non_sb_plan = if boss_ready_plan {
        enemy_slots
            .iter()
            .filter(|&&es| {
                if es == eff_sb_plan || (!inp.rout_victory_only && es == ctx.boss_slot) {
                    return false;
                }
                let eu = &sim.units[es as usize];
                let is_mobile = eu.mode == ai_mode::MOVE_TO || eu.mode == ai_mode::ATTACK_NEAREST;
                let thr_d = if is_mobile { 12 } else { 8 };
                our_slots.iter().any(|&os| {
                    manhattan(
                        sim.units[os as usize].x as usize,
                        sim.units[os as usize].y as usize,
                        eu.x as usize,
                        eu.y as usize,
                    ) <= thr_d
                })
            })
            .count()
    } else {
        non_sb_foes_plan
    };
    let farm_phase_b_plan = non_sb_foes_plan == 0 || (boss_ready_plan && local_non_sb_plan == 0);
    if style == PolicyStyle::SafeFarm
        && spare_sandbag
        && esc_side != 11
        && non_sb_foes_plan == 0
        && !ctx.all_rec_coords.is_empty()
        && !ctx.has_band_unit
        && !ctx.has_area_heal
        && !ctx.has_heal_tactic
    {
        if let Some(plan) = crate::planner::farm::generate_early_rec_farm_plan(inp, &sim, ctx, sc_buf) {
            return plan;
        }
    }
    let sup_under_24 = our_slots.iter().any(|&s| {
        let o = sim.officer_of(s);
        (o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY) && o.level < 24
    });
    let vip_confused = ctx.leader_slot != NONE
        && sim.units[ctx.leader_slot as usize].status == status::FIELD
        && (sim.units[ctx.leader_slot as usize].flags & unit_flag::CONFUSED) != 0;
    let vip_needs_heal_first = (vip_confused
        || vip_hp_ratio < 0.72
        || (ctx.leader_slot != NONE && role_plan.is_in_danger(ctx.leader_slot, vip_live_hp, true)))
        && style != PolicyStyle::Escape;
    let vip_farm_first = style == PolicyStyle::SafeFarm && farm_phase_b_plan && vip_hp_ratio >= 0.68 && !vip_needs_heal_first;
    // Dynamic Top-3 <Lv.99 climber ranks (MP-aware level+exp key excluding intel=94 lv>=98 guard) for SafeFarm & cleanup kill funneling
    let mut sub99_list: [(u8, u32); PLAYER_SLOTS] = [(NONE, 0); PLAYER_SLOTS];
    let mut sub99_len = 0usize;
    let mut sub99_lv_sum = 0u32;
    let mut sub99_max_lv = 0u8;
    for &s in &our_slots {
        let oo = sim.officer_of(s);
        sub99_lv_sum += oo.level as u32;
        if oo.level > sub99_max_lv {
            sub99_max_lv = oo.level;
        }
    }
    let early_snowball_ord = !our_slots.is_empty() && (sub99_lv_sum as f32) / (our_slots.len() as f32) < 16.0;
    for &s in &our_slots {
        let oo = sim.officer_of(s);
        if oo.cls == CLASS_BAND || oo.cls == CLASS_SUPPLY {
            continue;
        }
        if oo.level < 99 && !(oo.intel == 94 && oo.level >= 98) {
            let lv = oo.level as u32;
            let key = if early_snowball_ord && oo.level < 24 {
                if ctx.is_vip(s) {
                    continue; // Early hyper-carry Rank #0 is a non-VIP combat carry (e.g. Guan Yu / Zhang Fei)
                }
                let ew = ((inp.exp_weights[s as usize].max(0.0) * 100.0) as u32).min(1000);
                let stat = (oo.force as u32) + (oo.lead as u32);
                ew * 10_000 + lv * 200 + stat + (oo.exp as u32)
            } else {
                let ew = inp.exp_weights[s as usize];
                let ew_tier: u32 = if ew >= 2.2 { 2 } else if ew >= 1.1 { 1 } else { 0 };
                let mmp = max_mp(oo) as u32;
                let mp_b = if oo.level >= 24 && mmp >= 48 { mmp * 12 } else { 0 };
                let cls_b = if oo.level >= 24 && oo.cls == 5 { 600 } else { 0 };
                ew_tier * 2_000_000 + lv * lv * 6 + lv * 100 + (oo.exp as u32) + mp_b + cls_b
            };
            sub99_list[sub99_len] = (s, key);
            sub99_len += 1;
        }
    }
    sub99_list[..sub99_len].sort_by(|a, b| b.1.cmp(&a.1));
    let funnel_order_on = (early_snowball_ord && sub99_len >= 1 && our_slots.len() >= 2)
        || (sub99_max_lv >= 12 && our_slots.len() >= 3 && (sub99_lv_sum as usize) >= our_slots.len() * 6);
    let mut sub99_rank = [99u8; PLAYER_SLOTS];
    if funnel_order_on {
        for (ri, &(rs, _)) in sub99_list[..sub99_len].iter().enumerate() {
            sub99_rank[rs as usize] = ri as u8;
        }
    }
    // Check whether Rank #0 carry already has a reachable 1-shot kill right now:
    // if YES -> Rank #0 acts FIRST to claim the kill before teammates;
    // if NO -> softeners act BEFORE Rank #0 so they soften full-HP enemies and Rank #0 claims the kill right after!
    let rank0_slot = if funnel_order_on && sub99_len > 0 { sub99_list[0].0 } else { NONE };
    let rank0_higher_than_vip = rank0_slot != NONE
        && ctx.leader_slot != NONE
        && inp.exp_weights[rank0_slot as usize] > inp.exp_weights[ctx.leader_slot as usize] * 1.15;
    let mut rank0_has_kill_now = false;
    if rank0_slot != NONE && sim.units[rank0_slot as usize].status == status::FIELD {
        let ru = &sim.units[rank0_slot as usize];
        let ro = sim.officer_of(rank0_slot);
        if CLASS_RANGE[ro.cls as usize] != NONE && ro.cls != CLASS_BAND && ro.cls != CLASS_SUPPLY {
            let r_mp = move_points(ro, &st.items) as usize;
            let r_rng = if CLASS_RANGE[ro.cls as usize] >= 1 { 2usize } else { 1usize };
            let r_atk = attack_power(ro, ru.morale, &st.items);
            for &es in &enemy_slots {
                if (style == PolicyStyle::SafeFarm || spare_sandbag)
                    && (es == eff_sb_plan || (!inp.rout_victory_only && es == ctx.boss_slot))
                {
                    continue;
                }
                let eu = &sim.units[es as usize];
                if manhattan(ru.x as usize, ru.y as usize, eu.x as usize, eu.y as usize) <= r_mp + r_rng {
                    let eo = sim.officer_of(es);
                    let rdmg = physical_damage(
                        r_atk,
                        defence_power(eo, eu.morale, &st.items),
                        ro.cls,
                        eo.cls,
                        sim.terrain_at(st, eu.x as usize, eu.y as usize),
                        eo.hp,
                        false,
                    );
                    if rdmg >= eo.hp {
                        rank0_has_kill_now = true;
                        break;
                    }
                }
            }
        }
    }
    let rank0_has_support_mp = funnel_order_on
        && sub99_len > 0
        && {
            let r0 = sub99_list[0].0;
            let r0o = sim.officer_of(r0);
            r0o.level >= 24 && sim.units[r0 as usize].mp >= 4
        };
    let combat_kill_funnel = funnel_order_on
        && (esc_side == 7 || (early_snowball_ord && rank0_higher_than_vip))
        && style != PolicyStyle::Escape
        && style != PolicyStyle::RegroupHeal
        && style != PolicyStyle::BaitSafe;
    let soften_before_rank0 = combat_kill_funnel && !rank0_has_kill_now && !enemy_slots.is_empty();
    let cleanup_kill_funnel = combat_kill_funnel && enemy_slots.len() <= 6;
    let live_no_contact = matches!(style, PolicyStyle::Assault | PolicyStyle::Phalanx | PolicyStyle::BossStrike)
        && !enemy_slots.is_empty()
        && !enemy_slots.iter().any(|&es| {
            let eu = &sim.units[es as usize];
            our_slots.iter().any(|&os| {
                let ou = &sim.units[os as usize];
                manhattan(eu.x as usize, eu.y as usize, ou.x as usize, ou.y as usize) <= 8
            })
        });
    let mut ordered = our_slots.clone();
    ordered.sort_by_key(|&s| {
        if live_no_contact {
            let u = &sim.units[s as usize];
            let mt = sim.move_type_of(u);
            let d = goal_maps[mt].as_deref().map_or(0xffffu16, |gm| gm[u.y as usize * st.width + u.x as usize]);
            let inv_mp = 20u16.saturating_sub(move_points(sim.officer_of(s), &st.items) as u16);
            return (0u8, d, inv_mp, s);
        }
        let o = sim.officer_of(s);
        let vip = ctx.is_vip(s);
        let is_healer = o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY;
        let is_b = role_plan.is_breacher(s);
        let inv_atk = u16::MAX.saturating_sub(attack_power(o, sim.units[s as usize].morale, &st.items).clamp(0, 60000) as u16);
        let my_rk = sub99_rank[s as usize];
        let inv_exp_prio = if o.level >= 99 {
            60_000u16
        } else if (o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY) && o.level < sub99_max_lv {
            5u16
        } else if my_rk < 3 {
            (my_rk as u16) * 10 + 10
        } else if o.cls == CLASS_SORCERER && o.level < sub99_max_lv {
            35u16
        } else {
            let w_i = (inp.exp_weights[s as usize] * 100.0).clamp(0.0, 49_000.0) as u16;
            50_000u16.saturating_sub(w_i)
        };
        if enemy_slots.is_empty() && ctx.has_area_ambushes {
            let oid = sim.units[s as usize].officer as usize;
            let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
            let matches = inp.ambushes.iter().any(|az| az.x1 != 255 && (az.officer == NONE_U16 || az.officer == my_id));
            (if matches { 2u8 } else { 0u8 }, 0u16, 0u16, s)
        } else if style == PolicyStyle::SpecialWin {
            let is_sr = ((spec.special_runner_mask >> s) & 1) != 0;
            if is_sr && !vip {
                let u = &sim.units[s as usize];
                let mt = sim.move_type_of(u);
                let d = goal_maps[mt].as_deref().map_or(0xffffu16, |gm| gm[u.y as usize * st.width + u.x as usize]);
                let mp = (move_points(o, &st.items) as u32).max(2);
                let eta = if d == 0xffff { 0xffffu16 } else { (((d as u32) * 10) / mp).min(0xfffe) as u16 };
                (0u8, eta, d, s) // Fastest ETA non-VIP SpecialWin runners act FIRST to claim open lanes!
            } else if vip {
                (2u8, 0u16, 0u16, s)
            } else if is_healer {
                if enemy_slots.len() <= 2 { (1u8, 1u16, 0u16, s) } else { (3u8, 0u16, 0u16, s) }
            } else {
                (1u8, 0u16, inv_atk, s) // Non-runner escorts clear corridor guards & vacate duel tiles BEFORE VIP!
            }
        } else if style == PolicyStyle::Escape {
            if s == exit_runner_slot {
                (1u8, 0u16, 0u16, s)
            } else if vip {
                (2u8, 0u16, 0u16, s)
            } else {
                let u = &sim.units[s as usize];
                let my_d = ctx.escape_map.as_deref().map_or(0xffffu16, |em| em[u.y as usize * st.width + u.x as usize]);
                let d_vip = vip_pos.map_or(99usize, |(vx, vy)| manhattan(u.x as usize, u.y as usize, vx, vy));
                let mut can_heal_vip_now = false;
                if (vip_hp_ratio < 0.80 || vip_confused) && d_vip <= (move_points(o, &st.items) as usize) + 2 {
                    let mut cbuf = [0u8; TACTIC_COUNT];
                    let clen = castable_tactics_into(o, u.mp, &st.learn, &mut cbuf);
                    if cbuf[..clen].iter().any(|&t| t >= 24) {
                        can_heal_vip_now = true;
                    }
                }
                if can_heal_vip_now {
                    (0u8, 0u16, 0u16, s) // Heal wounded VIP FIRST before VIP sprints out of heal range (#40 맥)!
                } else if vip_esc_d < 0xffff && my_d < vip_esc_d {
                    (0u8, my_d.saturating_add(1), inv_atk, s) // Only vanguard strictly ahead of VIP moves first to clear passes!
                } else if is_healer {
                    (3u8, my_d, 0u16, s)
                } else {
                    (2u8, my_d / 3, inv_atk, s) // Trailing/beside escorts act AFTER VIP so they never box VIP in (#17 연주)!
                }
            }
        } else if vip_needs_heal_first && is_healer {
            (0u8, 0u16, 0u16, s)
        } else if style == PolicyStyle::SafeFarm && farm_phase_b_plan && !vip_needs_heal_first {
            let mut sb_is_mobile = false;
            let mut sb_needs_confuse = false;
            let mut on_hold_diag = false;
            for &ts in &[ctx.sandbag_slot, if !inp.rout_victory_only { ctx.boss_slot } else { NONE }] {
                if ts != NONE && sim.units[ts as usize].status == status::FIELD {
                    let tu = &sim.units[ts as usize];
                    let tc = sim.officer_of(ts).cls;
                    if tc != CLASS_BAND && tc != CLASS_SUPPLY && tc != 17 {
                        if tu.mode != ai_mode::HOLD {
                            sb_is_mobile = true;
                        } else if (sim.units[s as usize].x as usize).abs_diff(tu.x as usize) == 1
                            && (sim.units[s as usize].y as usize).abs_diff(tu.y as usize) == 1
                        {
                            on_hold_diag = true;
                        }
                        if (tu.flags & unit_flag::CONFUSED) == 0 {
                            sb_needs_confuse = true;
                        }
                    }
                }
            }
            let u = &sim.units[s as usize];
            let mut cbuf = [0u8; TACTIC_COUNT];
            let clen = castable_tactics_into(o, u.mp, &st.learn, &mut cbuf);
            let can_ctrl_now = cbuf[..clen].iter().any(|&t| (15..=20).contains(&t));
            let can_confuse_now = sb_needs_confuse && cbuf[..clen].iter().any(|&t| (15..=17).contains(&t));
            let my_hp_r = (o.hp as f32) / (max_hp(o).max(1) as f32);
            let is_chip_poker = rank0_has_support_mp
                && !vip
                && !is_healer
                && my_rk >= 2
                && my_hp_r >= 0.78
                && CLASS_ATTACK_TYPE[o.cls as usize] == 0
                && (!can_ctrl_now || u.mp < 8);
            if !sb_is_mobile && on_hold_diag && (!can_ctrl_now || o.level >= 99) {
                (0u8, 0u16, 0u16, s) // Out-of-MP / Lv.99 diagonal occupant steps off FIRST so fresh full-MP climbers rotate in!
            } else if can_confuse_now && sb_is_mobile && !vip {
                if my_hp_r >= 0.78 {
                    (0u8, inv_exp_prio, 0u16, s) // Perma-confuse unconfused MOBILE sandbag FIRST (healthy casters only!)
                } else {
                    (2u8, inv_exp_prio, 0u16, s)
                }
            } else if sup_under_24 {
                // Before Band/Supply unlock Lv.24 Area tactics (#30/#33), let highest-weight carries poke FIRST
                // so Supply heals (+12 EXP) & Band cheers (+12 EXP) fresh chip damage on the SAME turn!
                if !is_healer {
                    (1u8, inv_exp_prio, 0u16, s)
                } else if o.cls == CLASS_SUPPLY {
                    (3u8, 0u16, 0u16, s)
                } else {
                    (4u8, 0u16, 0u16, s)
                }
            } else if o.cls == CLASS_BAND {
                (1u8, inv_exp_prio, 0u16, s)
            } else if is_chip_poker {
                (1u8, 4u16, inv_atk, s) // Low-rank melee tank chips sandbag FIRST so Rank #0 immediately gets #21/#24 targets!
            } else if my_rk == 0 && (sub99_max_lv >= 12 || early_snowball_ord) && o.level < 99 {
                (1u8, 10u16, 0u16, s) // Rank #0 climber gets first dibs on fresh #21/#24 targets & open immune diagonals!
            } else if vip && o.level < 35 {
                (1u8, 14u16, 0u16, s) // Under-leveled VIP gets next priority on safe farm tiles!
            } else if vip {
                (2u8, 0u16, 0u16, s)
            } else if o.cls == CLASS_SUPPLY || o.cls == CLASS_SORCERER || max_mp(o) >= 12 {
                (3u8, inv_exp_prio, 0u16, s)
            } else {
                (4u8, inv_exp_prio, 0u16, s)
            }
        } else if vip && (vip_farm_first || (vip_has_safe_kill && !vip_needs_heal_first && !rank0_higher_than_vip)) {
            (0u8, 0u16, 0u16, s)
        } else if soften_before_rank0 && my_rk == 0 {
            (3u8, 0u16, inv_atk, s) // Rank #0 hyper-carry acts right AFTER softeners to claim 1-shot kills!
        } else if vip {
            (3u8, 5u16, 0u16, s)
        } else if is_b {
            let rk_p = if combat_kill_funnel && my_rk == 0 {
                0u16
            } else if cleanup_kill_funnel && my_rk < 3 {
                my_rk as u16
            } else {
                10u16
            };
            (1u8, rk_p, inv_atk, s)
        } else if is_healer {
            (4u8, 0u16, 0u16, s)
        } else {
            let rk_p = if combat_kill_funnel && my_rk == 0 {
                0u16
            } else if cleanup_kill_funnel && my_rk < 3 {
                my_rk as u16
            } else {
                10u16
            };
            (2u8, rk_p, inv_atk, s)
        }
    });

    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut actions = Vec::with_capacity(ordered.len());
    let mut tm_dirty = false;
    let mut sb_started_unconfused = 0u32;
    let mut sb_confuse_cnt = [0u8; 32];
    if style == PolicyStyle::SafeFarm && farm_phase_b_plan {
        for &es in &enemy_slots {
            if (es as usize) >= PLAYER_SLOTS && (es as usize) < UNIT_SLOTS {
                let eu = &sim.units[es as usize];
                let eo = sim.officer_of(es);
                if eu.mode != ai_mode::HOLD
                    && (eu.flags & unit_flag::CONFUSED) == 0
                    && eo.cls != CLASS_BAND
                    && eo.cls != CLASS_SUPPLY
                    && eo.cls != 17
                {
                    sb_started_unconfused |= 1u32 << ((es as usize) - PLAYER_SLOTS);
                }
            }
        }
    }

    for &s in &ordered {
        if sim.units[s as usize].status != status::FIELD {
            continue;
        }
        // CRITICAL: Refresh ThreatMap & vip_front_dist LIVE right before VIP acts so VIP sees
        // exact post-ally-move ZOC walls (prevents #10 T3 solo-VIP walk-in) AND newly killed enemy lanes (#12 T6)!
        if (ctx.is_vip(s) || (esc_side == 13 && ctx.can_trigger_exit(inp, s))) && tm_dirty {
            let live_foes = get_alive_enemies(&sim);
            tm = crate::planner::context::compute_threat_map_with_wakeups(st, &sim, &live_foes, wake_mask);
            escort_center = compute_vip_rear_anchor(st, &sim, ctx, &tm, &ordered, &live_foes);
            vip_front_dist = 0xffffu16;
            for &os in &ordered {
                if !ctx.is_vip(os) && sim.units[os as usize].status == status::FIELD {
                    let ou = &sim.units[os as usize];
                    let omt = sim.move_type_of(ou);
                    if let Some(ref gm) = goal_maps[omt] {
                        let d = gm[ou.y as usize * st.width + ou.x as usize];
                        if d < vip_front_dist {
                            vip_front_dist = d;
                        }
                    }
                }
            }
            tm_dirty = false;
        }
        // Keep VIP live coordinates/HP & dynamic focus target updated after each unit acts!
        if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
            let lu = &sim.units[ctx.leader_slot as usize];
            let lo = sim.officer_of(ctx.leader_slot);
            vip_pos = Some((lu.x as usize, lu.y as usize));
            vip_hp_ratio = (lo.hp as f32) / (max_hp(lo).max(1) as f32);
        }
        let dir_focus = inp.directive.first_alive_focus(&sim);
        let focus_slot = if dir_focus != NONE
            && !(spare_sandbag && (dir_focus == ctx.sandbag_slot || (!inp.rout_victory_only && dir_focus == ctx.boss_slot)))
        {
            dir_focus
        } else if role_plan.focus_target != NONE
            && sim.units[role_plan.focus_target as usize].status == status::FIELD
            && !(spare_sandbag && (role_plan.focus_target == ctx.sandbag_slot || (!inp.rout_victory_only && role_plan.focus_target == ctx.boss_slot)))
        {
            role_plan.focus_target
        } else {
            pick_focus_target(inp, &sim, ctx, &ordered, &role_plan.vip_pursuers, if spare_sandbag { PolicyStyle::SafeFarm } else { style })
        };
        let mut sb_backup_confuse_mask = 0u32;
        if sb_started_unconfused != 0 {
            let mut m = sb_started_unconfused;
            while m != 0 {
                let b = m.trailing_zeros() as usize;
                m &= m - 1;
                let es = (PLAYER_SLOTS + b) as u8;
                let still_unconf = (sim.units[es as usize].flags & unit_flag::CONFUSED) == 0;
                if sb_confuse_cnt[b] < (if still_unconf { 4 } else { 2 }) {
                    sb_backup_confuse_mask |= 1u32 << b;
                }
            }
        }
        let mt = sim.move_type_of(&sim.units[s as usize]);
        let unit_goal_dist = if esc_side == 13 && ctx.can_trigger_exit(inp, s) && ctx.escape_map.is_some() {
            ctx.escape_map.as_deref()
        } else {
            goal_maps[mt].as_deref()
        };
        let uctx = UnitGenCtx {
            goal_dist: unit_goal_dist,
            rec_dist: rec_maps[mt].as_deref(),
            switch_dist: spec.switch_dists[s as usize].as_deref(),
            switch_target: spec.switch_targets[s as usize],
            switch_is_victory: spec.switch_is_victory[s as usize],
            special_runner_mask: spec.special_runner_mask,
            direct_sprint: !flank_escape,
            spare_sandbag: spare_sandbag || style == PolicyStyle::SafeFarm,
            support_safe: esc_side == 2,
            specialist_mode: match esc_side {
                4 => 1,
                5 => 2,
                6 => 3,
                7 => 4,
                8 => 5,
                9 => 6,
                10 => 7,
                11 => 8,
                13 => 9,
                _ => 0,
            },
            sb_backup_confuse_mask,
            escort_center,
            vip_pos,
            vip_hp_ratio,
            vip_front_dist,
            bait_slot,
            focus_slot,
            vip_threateners: &role_plan.vip_pursuers,
            role_plan: &role_plan,
            sim_turn_offset,
        };
        let cands = generate_unit_candidates(inp, &sim, ctx, &tm, style, s, &uctx, &mut grid_buf, 4);
        let best = if let Some(first) = cands.first() {
            first.action
        } else {
            let u = &sim.units[s as usize];
            DirectAction { slot: s, dest_x: u.x, dest_y: u.y, kind: DirectKind::Wait, id: 0, target: NONE }
        };
        if best.kind == DirectKind::Tactic
            && (15..=17).contains(&best.id)
            && (best.target as usize) >= PLAYER_SLOTS
            && (best.target as usize) < UNIT_SLOTS
        {
            let bi = (best.target as usize) - PLAYER_SLOTS;
            sb_confuse_cnt[bi] = sb_confuse_cnt[bi].saturating_add(1);
        }
        let pre_x = sim.units[s as usize].x;
        let pre_y = sim.units[s as usize].y;
        let (_, left) = execute_direct_unit(st, &mut sim, sc_buf, &best);
        for &ls in left.as_slice() {
            unit_leaves(st, &mut sim, ls);
        }
        if best.dest_x != pre_x || best.dest_y != pre_y || left.len > 0 || best.kind == DirectKind::Tactic {
            tm_dirty = true;
        }
        actions.push(best);
    }
    actions
}
