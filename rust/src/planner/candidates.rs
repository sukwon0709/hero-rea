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
    pub escort_center: Option<(usize, usize)>,
    pub vip_pos: Option<(usize, usize)>,
    pub vip_hp_ratio: f32,
    pub vip_front_dist: u16,
    pub bait_slot: u8,
    pub focus_slot: u8,
    pub vip_threateners: &'a [u8],
    pub role_plan: &'a SquadRolePlan,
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
    let w_exp = inp.exp_weights[slot as usize] * if vip_needs_lv { 1.45 } else { 1.0 };
    let atk_range = CLASS_RANGE[o.cls as usize];
    let atk = attack_power(o, u.morale, &st.items);
    let is_escape = style == PolicyStyle::Escape;
    let is_farm = style == PolicyStyle::SafeFarm;
    let is_boss_strike = style == PolicyStyle::BossStrike;
    let is_bait = style == PolicyStyle::BaitSafe;
    let is_regroup = style == PolicyStyle::RegroupHeal;
    let is_choke = style == PolicyStyle::ChokeHold;
    let is_regroup_vip = style == PolicyStyle::RegroupVip;
    let is_baiter = is_bait && slot == uctx.bait_slot;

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
    let zero_enemy_ambush = alive_enemies.is_empty() && !inp.ambushes.is_empty();
    let matches_zero_ambush = zero_enemy_ambush
        && inp.ambushes.iter().any(|az| az.officer == NONE_U16 || az.officer == my_id);

    // Closest enemy to VIP for escort ZOC-intercept screening in ESCAPE mode
    let mut vip_nearest_pursuer: Option<(usize, usize)> = None;
    if is_escape && !vip {
        if let Some((vx, vy)) = uctx.vip_pos {
            let mut best_d = 9usize;
            for &es in &alive_enemies {
                let eu = &sim.units[es as usize];
                if (eu.flags & unit_flag::CONFUSED) != 0 {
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

    let threat_w = match style {
        PolicyStyle::Phalanx => 0.42,
        PolicyStyle::Assault => 0.14,
        PolicyStyle::BaitSafe => 0.55,
        PolicyStyle::BossStrike => 0.08,
        PolicyStyle::SafeFarm => 0.45,
        PolicyStyle::Escape => 0.28,
        PolicyStyle::RegroupHeal => 1.15,
        PolicyStyle::ChokeHold => 0.72,
        PolicyStyle::RegroupVip => 0.65,
    };

    // Band `+` cross aura bonus helper (adjacent to ANY ally needing MP / Band units — includes Lord & combat casters!)
    let my_max_mp = max_mp(o).min(255) as u8;
    let my_needs_mp = !is_band && my_max_mp >= 8 && u.mp < my_max_mp;
    let my_mp_starved = !is_band && my_max_mp >= 12 && u.mp < 16;
    let band_cross_bonus = |tx: usize, ty: usize| -> f32 {
        if is_escape || (is_boss_strike && ctx.pace_tight && !my_mp_starved) {
            return 0.0;
        }
        let mut bonus = 0.0f32;
        for dir in 0..4usize {
            let Some((nx, ny)) = neighbour(st, tx, ty, dir) else {
                continue;
            };
            let ns = sim.unit_at(st, nx, ny);
            if ns == NONE || ns == slot || !side_of(ns) {
                continue;
            }
            let no = sim.officer_of(ns);
            let nmax = max_mp(no).min(255) as u8;
            let nmp = sim.units[ns as usize].mp;
            if is_band {
                if nmax >= 12 && nmp < 16 {
                    bonus += if ctx.hold_boss_cleanup { 380.0 } else if is_farm { 220.0 } else { 190.0 };
                } else if nmax >= 8 && (nmp < nmax || no.cls == CLASS_BAND || no.cls == CLASS_SUPPLY || no.cls == CLASS_SORCERER) {
                    bonus += if is_farm { 160.0 } else { 75.0 };
                }
            } else if no.cls == CLASS_BAND {
                if my_mp_starved {
                    bonus += if ctx.hold_boss_cleanup { 360.0 } else if is_farm { 210.0 } else { 180.0 };
                } else if my_needs_mp || is_supply || o.cls == CLASS_SORCERER {
                    bonus += if is_farm { 160.0 } else { 75.0 };
                }
            }
        }
        bonus
    };

    let mut range_buf = [NONE; 28];
    let passive_siege_breach = !vip
        && !is_escape
        && !is_farm
        && !is_regroup
        && ctx.nearby_charging_enemies == 0
        && ctx.pace_ratio >= 0.54
        && hp_ratio >= 0.72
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
    let suppress_exit_tile = !is_escape
        && inp.preferred_victory != 1
        && alive_enemies.len() > 3
        && ctx.rem_turns > ctx.finish_buffer + 5
        && !boss_in_or_near_exit;

    for &(tx, ty) in &tiles {
        let tidx = ty * st.width + tx;
        if ctx.escape_cells[tidx] {
            if !can_exit && is_escape && inp.escape_coords.len() <= 2 {
                continue;
            }
            if can_exit && suppress_exit_tile {
                continue;
            }
        }

        let t_def = terrain_defence(sim.terrain_idx(st, tidx)) as f32;
        let is_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, tx, ty);
        let (in_dmg, max_hit, attackers) = estimate_cell_damage(st, sim, tm, slot, tx, ty, NONE);
        let has_ctrl = tm.cell_has_control[tidx] != 0;
        let eff_dmg = (in_dmg as f32) * (if vip && !is_escape { 1.25 } else { 1.0 }) * (if attackers >= 2 { 1.10 } else { 1.0 });
        let allow_risky_breach = passive_siege_breach
            || (ctx.hold_boss_cleanup && !vip && !is_escape && !is_farm && !is_regroup && hp_ratio >= 0.65 && (is_boss_strike || style == PolicyStyle::Assault))
            || (is_boss_strike
                && !vip
                && (ctx.rem_turns <= ctx.finish_buffer + 8 || ctx.pace_tight || alive_enemies.len() <= 6));
        let vip_lethal_r = if is_escape {
            if hp_ratio < 0.55 { 0.65 } else { 0.85 }
        } else if hp_ratio < 0.65 {
            0.50
        } else {
            0.60
        };
        let vip_single_mult = if is_escape { 1.25 } else { 1.65 };
        let lethal = if vip {
            eff_dmg >= (o.hp as f32) * vip_lethal_r
                || (max_hit as f32) * vip_single_mult >= (o.hp as f32)
                || (u.morale < 35 && (attackers > 0 || has_ctrl))
        } else {
            eff_dmg >= (o.hp as f32) * (if allow_risky_breach && ctx.hold_boss_cleanup { 1.95 } else if allow_risky_breach { 1.42 } else if is_boss_strike { 1.15 } else { 0.92 })
        };

        let is_zoc_intercept = is_escape
            && !vip
            && !inp.any_ally_exit
            && uctx.vip_pos.map_or(false, |(vx, vy)| {
                manhattan(tx, ty, vx, vy) <= 5
                    && uctx.role_plan.vip_pursuers.iter().any(|&ps| {
                        let pu = &sim.units[ps as usize];
                        pu.status == status::FIELD
                            && manhattan(tx, ty, pu.x as usize, pu.y as usize) == 1
                            && 1 < manhattan(vx, vy, pu.x as usize, pu.y as usize)
                    })
            });

        let mut pos_sc = 0.0f32;
        if lethal {
            pos_sc -= if vip {
                if is_escape { 12_500.0 + eff_dmg * 3.0 } else { 15_000.0 + eff_dmg * 4.0 }
            } else if is_zoc_intercept {
                (4_400.0 + eff_dmg * 2.0) * 0.22
            } else if allow_risky_breach {
                380.0 + eff_dmg * 0.40
            } else {
                4_400.0 + eff_dmg * 2.0
            };
        } else {
            if vip && has_ctrl && !is_escape {
                pos_sc -= if hp_ratio < 0.60 { 1_300.0 } else { 550.0 };
            }
            let vip_safe_farm_chip = vip && is_farm && attackers <= 1 && eff_dmg < (o.hp as f32) * 0.25 && hp_ratio >= 0.72;
            if vip && attackers >= 2 {
                pos_sc -= if is_escape {
                    1_800.0 + ((attackers - 2) as f32) * 750.0
                } else {
                    2_400.0 + ((attackers - 2) as f32) * 850.0
                };
            } else if vip
                && attackers >= 1
                && ctx.tracked_ours.len() >= 3
                && !is_escape
                && !vip_safe_farm_chip
                && !(vip_solo_combatant && (is_boss_strike || ctx.hold_boss_cleanup))
                && !(has_active_defect && alive_enemies.len() <= 2)
            {
                pos_sc -= 720.0;
            }
            pos_sc -= eff_dmg * (if vip { if is_escape { 0.55 } else if vip_safe_farm_chip { 0.20 } else { 0.70 } } else if is_support { 0.50 } else if is_baiter { 0.12 } else { threat_w });
            if !vip && attackers >= 2 {
                pos_sc -= ((attackers - 1) as f32) * (if is_baiter {
                    1_700.0
                } else if is_regroup {
                    1_850.0
                } else if is_zoc_intercept {
                    180.0
                } else if allow_risky_breach {
                    200.0
                } else if is_boss_strike {
                    680.0
                } else if is_escape {
                    260.0
                } else if style == PolicyStyle::Phalanx {
                    1_450.0
                } else {
                    700.0
                });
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
                    && !is_farm
                    && !is_regroup
                    && !is_boss_strike
                    && !ctx.hold_boss_cleanup
                    && alive_enemies.len() >= 3)
            {
                if attackers >= 1 && attackers <= max_pull && (o.hp as f32) - eff_dmg >= (mh as f32) * 0.44 {
                    pos_sc += (if is_baiter { 880.0 } else { 420.0 }) + t_def * 8.0 + if is_rec { 280.0 } else { 0.0 };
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
                }
                if is_regroup {
                    pos_sc += 320.0;
                }
                if !is_boss_strike && !is_escape && hp_ratio < (if vip { 0.68 } else { 0.45 }) {
                    pos_sc += 240.0;
                }
            }
        }

        // Recovery-tile castle gate rotation: healthy BREACHERs hold the gate; wounded/weak allies vacate it!
        if tidx < uctx.role_plan.boss_gate_cells.len() && uctx.role_plan.boss_gate_cells[tidx] {
            if is_breacher && hp_ratio >= 0.56 {
                pos_sc += 360.0;
            } else if !vip && (hp_ratio < 0.42 || is_role_support) {
                pos_sc -= 850.0;
            }
        }

        let needs_rec_shuttle = zero_items
            && !is_escape
            && !is_farm
            && !is_boss_strike
            && !ctx.hold_boss_cleanup
            && !ctx.pace_tight
            && ((vip && hp_ratio < 0.72) || (!vip && hp_ratio < 0.54));

        let zero_item_fortress = zero_items && !is_escape && !is_boss_strike && !ctx.hold_boss_cleanup && !ctx.pace_tight;
        pos_sc += t_def
            * (if attackers > 0 {
                if zero_item_fortress { 11.5 } else { 6.0 }
            } else if zero_item_fortress {
                4.2
            } else {
                2.0
            });
        if is_rec {
            if needs_rec_shuttle && attackers == 0 {
                pos_sc += 820.0; // Park wounded 0-item unit on safe village/fort to heal +20% HP/turn!
            } else if zero_item_fortress && (hp_ratio < 0.92 || attackers > 0) {
                pos_sc += if hp_ratio < 0.75 { 680.0 } else { 340.0 };
            } else if hp_ratio < 0.90 || u.morale < 75 {
                pos_sc += if hp_ratio < 0.60 { 420.0 } else { 180.0 };
            }
        }
        pos_sc += band_cross_bonus(tx, ty);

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
        } else if ctx.ambush_cells[tidx] && alive_enemies.len() >= 2 && !is_boss_strike {
            pos_sc -= if is_escape {
                260.0 // Prefer short flank around ambush, NEVER freeze VIP at the escape choke!
            } else if vip {
                2_400.0
            } else if ctx.nearby_charging_enemies >= 1 {
                1_500.0
            } else {
                280.0
            };
        }
        if vip && !is_escape && !inp.turn_reinforcements.is_empty() {
            let cur_t1 = (inp.turn as i32) + 1;
            for rein in &inp.turn_reinforcements {
                let dt = (rein.turn as i32) - cur_t1;
                if dt >= 0 && dt <= 2 {
                    if rein.spawn_coords.iter().any(|&(rx, ry)| manhattan(tx, ty, rx as usize, ry as usize) <= 4) {
                        pos_sc -= if dt <= 1 { 1_350.0 } else { 750.0 };
                        break;
                    }
                }
            }
        }

        // Dijkstra progress toward primary objective (balanced 0..=14 threat-weighted Dijkstra in ESCAPE)
        let mut prog = 0i32;
        if let Some(gd) = uctx.goal_dist {
            let nd = gd[tidx];
            if nd < 0xffff && my_dist < 0xffff {
                let raw_p = (my_dist as i32) - (nd as i32);
                prog = if is_escape { raw_p.clamp(-10, 10) } else { raw_p };
            }
            // In ESCAPE mode, prevent non-exiter escorts from body-blocking narrow passes/bridges within VIP's sprint reach!
            if is_escape && !can_exit && !inp.any_ally_exit && nd < 0xffff {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let vip_d = gd[vy * st.width + vx];
                    let vip_mp = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
                        move_points(sim.officer_of(ctx.leader_slot), &st.items) as u16
                    } else {
                        5
                    };
                    if vip_d < 0xffff && nd < vip_d && nd.saturating_add(vip_mp + 2) >= vip_d {
                        let mut passable_n = 0u8;
                        let vmt = if ctx.leader_slot != NONE {
                            sim.move_type_of(&sim.units[ctx.leader_slot as usize])
                        } else {
                            0
                        };
                        for dir in 0..4usize {
                            if let Some((nx, ny)) = neighbour(st, tx, ty, dir) {
                                if move_cost(vmt, sim.terrain_at(st, nx, ny)) < 100 {
                                    passable_n += 1;
                                }
                            }
                        }
                        if passable_n <= 2 {
                            pos_sc -= 3_200.0; // Strictly vacate 1-tile choke/bridge within VIP's sprint reach!
                        } else if manhattan(tx, ty, vx, vy) <= 3 {
                            pos_sc -= 850.0; // Don't clog open road directly in front of VIP!
                        }
                    }
                }
            }
        }
        let prog_mult = if zero_enemy_ambush {
            if matches_zero_ambush { 280.0 } else { 0.0 }
        } else if is_escape {
            if can_exit {
                580.0
            } else if vip {
                0.0 // Non-exiter VIP (e.g. #23 신야1 where another officer holds the exit) MUST strictly evade enemies!
            } else if zero_items && !is_band && !is_supply && uctx.vip_threateners.is_empty() {
                260.0 // 0-item vanguard escorts sprint ahead along escape corridor to clear blockers & absorb ambushes!
            } else if !uctx.vip_threateners.is_empty() {
                if zero_items { 80.0 } else { 32.0 }
            } else {
                if zero_items { 140.0 } else { 120.0 }
            }
        } else if needs_rec_shuttle {
            0.0 // Wounded 0-item unit rotates back to recovery terrain while healthy allies hold the line!
        } else if is_boss_strike {
            if vip {
                if vip_solo_combatant { 125.0 } else { 14.0 }
            } else {
                215.0
            }
        } else if is_farm {
            if vip && hp_ratio >= 0.72 { 38.0 } else { 12.0 }
        } else if is_regroup_vip {
            if vip { 0.0 } else { 95.0 }
        } else if is_choke {
            if vip || is_support { 0.0 } else { 42.0 }
        } else if is_regroup {
            0.0
        } else if is_bait {
            if is_baiter { 55.0 } else { 14.0 }
        } else if style == PolicyStyle::Assault {
            if vip {
                if vip_solo_combatant && ctx.hold_boss_cleanup { 110.0 } else { 18.0 }
            } else if passive_siege_breach {
                155.0
            } else if ctx.nearby_charging_enemies == 0 {
                125.0
            } else {
                58.0
            }
        } else {
            // Phalanx: on 0-item vs charging wave, anchor on high-DEF/village terrain instead of marching onto open plains!
            if vip {
                if vip_solo_combatant && ctx.hold_boss_cleanup { 95.0 } else { 14.0 }
            } else if ctx.nearby_charging_enemies == 0 && ctx.avg_squad_hp_ratio >= 0.72 {
                105.0
            } else if zero_items && ctx.nearby_charging_enemies >= 2 && !ctx.pace_tight {
                8.0
            } else {
                32.0
            }
        };

        // Generalized BREACHER pull-edge positioning (strictly Dijkstra — never Manhattan through castle walls!)
        let mut role_pull = 0.0f32;
        if is_breacher && !needs_rec_shuttle && my_breach_dist < 0xffff {
            if let Some(bd) = uctx.role_plan.breach_edge_dist.as_deref() {
                let nd = bd[tidx];
                if nd < 0xffff {
                    role_pull += ((my_breach_dist as i32) - (nd as i32)) as f32 * (if is_bait { 95.0 } else { 52.0 });
                }
            }
        }
        // Active duel / defection / instant-win adjacency approach gradient when distance > 1
        if !is_escape && !lethal && !my_duels.is_empty() {
            let mut best_duel_pull = 0.0f32;
            for d in &my_duels {
                if d.ends_battle && is_farm {
                    continue;
                }
                let eu = &sim.units[d.enemy_slot as usize];
                let d_prev = manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) as i32;
                let d_now = manhattan(tx, ty, eu.x as usize, eu.y as usize) as i32;
                if d_prev > 1 && (d.is_defect || d_prev <= 10) {
                    let mult = if d.is_defect && (alive_enemies.len() <= 3 || ctx.hold_boss_cleanup) {
                        340.0
                    } else if d.is_defect {
                        180.0
                    } else {
                        115.0
                    };
                    let pull = ((d_prev - d_now) as f32) * mult;
                    if pull > best_duel_pull {
                        best_duel_pull = pull;
                    }
                }
            }
            role_pull += best_duel_pull;
        }

        // Action-tile forward tie-breaker (vital so ESCAPE VIP moves + self-heals on the same turn!)
        let act_prog_bonus = if is_escape && can_exit {
            (prog as f32) * 460.0
        } else if is_boss_strike && !vip {
            (prog as f32) * 38.0
        } else if !is_farm && !is_regroup && !needs_rec_shuttle && !vip {
            (prog as f32) * 18.0
        } else {
            0.0
        };

        // Per-unit & RegroupHeal recovery-terrain shuttle gradient (works in ALL combat styles on 0-item!)
        let mut rec_pull = 0.0f32;
        if (is_regroup && hp_ratio < 0.80) || needs_rec_shuttle {
            if let Some(rd) = uctx.rec_dist {
                let nd = rd[tidx];
                if nd < 0xffff && my_rec_dist < 0xffff {
                    let mult = if needs_rec_shuttle { 175.0 } else { 130.0 };
                    rec_pull = ((my_rec_dist as i32) - (nd as i32)) as f32 * mult;
                }
            }
        }

        // Switch Dijkstra routing (castle gates / drawbridges like #43 완2 & #46 허창2 — active even in ESCAPE for non-VIP!)
        let mut switch_pull = 0.0f32;
        if !vip && uctx.switch_target.is_some() {
            if let Some(sd) = uctx.switch_dist {
                let nd = sd[tidx];
                if nd < 0xffff && my_sw_dist < 0xffff {
                    switch_pull = ((my_sw_dist as i32) - (nd as i32)) as f32 * 215.0;
                }
            }
        }

        // VIP cohesion, frontline screen & ANTI-CORNER-TRAP guard!
        let mut vip_pos_adj = 0.0f32;
        if is_escape && vip && !can_exit {
            // Non-exiter VIP in ESCAPE: strictly flee incoming threats & shelter on high-DEF/recovery terrain!
            if attackers == 0 {
                vip_pos_adj += 1_500.0;
            } else {
                vip_pos_adj -= eff_dmg * 2.2 + (attackers as f32) * 750.0;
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
                vip_pos_adj += (min_ed.min(10) as f32) * 85.0;
            }
            if is_rec {
                vip_pos_adj += 550.0;
            }
        } else if vip
            && !is_escape
            && !zero_enemy_ambush
            && !is_farm
            && !(has_active_defect && alive_enemies.len() <= 2)
            && !(vip_solo_combatant && (is_boss_strike || ctx.hold_boss_cleanup))
        {
            if let Some((cx, cy)) = uctx.escort_center {
                let d_prev = manhattan(u.x as usize, u.y as usize, cx, cy) as i32;
                let d_now = manhattan(tx, ty, cx, cy) as i32;
                let max_d = d_prev.max(d_now);
                vip_pos_adj += ((d_prev - d_now) as f32) * (if max_d > 5 { 210.0 } else { 48.0 });
                if d_now > 5 && d_now > d_prev {
                    vip_pos_adj -= ((d_now - 5) as f32) * 240.0;
                }
            }
            if let Some(gd) = uctx.goal_dist {
                if uctx.vip_front_dist < 999 && gd[tidx] < uctx.vip_front_dist && (ctx.tracked_ours.len() >= 3 || in_dmg > 0) {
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

        // Escort ZOC-Intercept Screening in ESCAPE & COMBAT mode + VIP Healer/Rescuer pull!
        let mut rescue_pull = 0.0f32;
        if is_escape && !vip {
            if is_zoc_intercept {
                rescue_pull += 2_400.0;
            } else if let Some((px, py)) = vip_nearest_pursuer {
                let d_prev = manhattan(u.x as usize, u.y as usize, px, py) as i32;
                let d_now = manhattan(tx, ty, px, py) as i32;
                let p_near_vip = uctx.vip_pos.map_or(false, |(vx, vy)| manhattan(vx, vy, px, py) <= 8);
                if p_near_vip && d_now == 1 {
                    rescue_pull += 1_750.0;
                } else if p_near_vip && d_prev <= 18 {
                    rescue_pull += ((d_prev - d_now) as f32) * (if d_prev <= 9 { 220.0 } else { 150.0 });
                }
            }
            if !can_exit && rescue_pull == 0.0 {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let is_behind_vip = uctx.goal_dist.map_or(true, |gd| {
                        let vd = gd[vy * st.width + vx];
                        vd == 0xffff || my_dist > vd.saturating_add(2)
                    });
                    if is_behind_vip || !uctx.vip_threateners.is_empty() {
                        let d_prev = manhattan(u.x as usize, u.y as usize, vx, vy) as i32;
                        let d_now = manhattan(tx, ty, vx, vy) as i32;
                        if d_prev > 4 && d_now < d_prev {
                            rescue_pull += ((d_prev - d_now) as f32) * 140.0;
                        }
                    }
                }
            }
            if has_hp_heal_cap && (uctx.vip_hp_ratio < 0.78 || (ctx.leader_slot != NONE && uctx.role_plan.is_in_danger(ctx.leader_slot, sim.officer_of(ctx.leader_slot).hp, true))) {
                if let Some((vx, vy)) = uctx.vip_pos {
                    let d_prev = manhattan(u.x as usize, u.y as usize, vx, vy) as i32;
                    let d_now = manhattan(tx, ty, vx, vy) as i32;
                    if d_prev <= 8 && d_now >= 1 {
                        rescue_pull += ((d_prev - d_now) as f32) * 240.0;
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
        let move_sc = pos_sc + (prog as f32) * prog_mult + role_pull + rec_pull + switch_pull + vip_pos_adj + rescue_pull;

        // --- Category 0: SPECIAL OBJECTIVES (Exit, Duel/Defection, Switch, Treasure) ---
        if can_exit && ctx.escape_cells[tidx] && !suppress_exit_tile {
            offer(ScoredAction {
                action: DirectAction { slot, dest_x: tx as u8, dest_y: ty as u8, kind: DirectKind::Wait, id: 0, target: NONE },
                score: 50_000.0,
                cat_score: 50_000.0,
                expected_exp: 0,
                kills: false,
                category: 0,
            });
        }
        for d in &my_duels {
            let eu = &sim.units[d.enemy_slot as usize];
            if manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1 {
                if d.ends_battle && is_farm {
                    continue;
                }
                let duel_sc = pos_sc + if d.is_defect { 14_000.0 } else if d.ends_battle { 11_000.0 } else { 8_500.0 };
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
            if swx == tx && swy == ty && !lethal {
                let sw_sc = pos_sc + 9_500.0;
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
                let tr_sc = pos_sc + 1_600.0;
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
            let stay_sc = move_sc + if is_rec && hp_ratio < 0.85 { 240.0 } else { -35.0 };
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
        if atk_range != NONE && !is_band && !is_supply {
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
                let protected_defect = ctx.rem_turns > 3
                    && inp.duels.iter().any(|d| {
                        d.is_defect && d.enemy_slot == es && sim.units[d.ally_slot as usize].status == status::FIELD
                    });
                if protected_defect {
                    continue;
                }
                let protected_sb = is_farm && (es == ctx.sandbag_slot || alive_enemies.len() <= 1);
                if protected_sb && (kills || eo.hp.saturating_sub(dmg) < 140) {
                    continue;
                }
                if is_escape && vip && !kills {
                    continue;
                }

                let mut counter_pen = 0.0f32;
                if !kills && CLASS_ATTACK_TYPE[eo.cls as usize] == 0 && (eu.flags & unit_flag::CONFUSED) == 0 {
                    let raw_c = physical_damage(
                        attack_power(eo, eu.morale, &st.items),
                        defence_power(o, u.morale, &st.items),
                        eo.cls,
                        o.cls,
                        sim.terrain_idx(st, tidx),
                        o.hp,
                        true,
                    ) as f32;
                    if raw_c >= (o.hp as f32) * (if vip { 0.65 } else { 0.92 }) {
                        continue;
                    }
                    if zero_items && is_farm && (raw_c >= (o.hp as f32) * 0.35 || hp_ratio < 0.70) {
                        continue;
                    }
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

                let raw_exp = combat_exp(true, o.level, eo.level, kills, es) as i32;
                let mut sc = pos_sc + vip_pos_adj + act_prog_bonus + (if is_escape && !vip { rescue_pull * 0.65 } else { 0.0 }) + (raw_exp as f32) * 24.0 * w_exp - counter_pen;
                let eo_mhp = max_hp(eo).max(1) as f32;
                let missing_r = 1.0 - (eo.hp as f32) / eo_mhp;
                let foe_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
                if !protected_sb {
                    sc += missing_r * 1_350.0;
                    if es == uctx.focus_slot {
                        sc += if kills { 1_350.0 } else { 1_050.0 };
                        if !kills && foe_on_rec && !is_farm {
                            sc += 480.0; // Concentrate burst onto recovery-terrain fort defenders to overcome +20% regen!
                        }
                    } else if !kills && foe_on_rec && !is_farm && (dmg as f32) < eo_mhp * 0.22 && (eu.flags & unit_flag::CONFUSED) == 0 {
                        sc -= 420.0; // Avoid wasted solo pokes completely erased by +20% recovery terrain regen!
                    }
                    if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == CLASS_SORCERER {
                        sc += 340.0;
                    }
                    if uctx.vip_threateners.contains(&es) && !vip {
                        sc += if kills { 1_650.0 } else { 850.0 };
                    }
                    if is_escape && !vip {
                        if inp.escape_coords.iter().any(|&(ex, ey)| manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize) <= 2) {
                            sc += if kills { 2_200.0 } else { 1_150.0 };
                        } else if let (Some((vx, vy)), Some(gd)) = (uctx.vip_pos, uctx.goal_dist) {
                            let vip_d = gd[vy * st.width + vx];
                            let foe_d = gd[eu.y as usize * st.width + eu.x as usize];
                            if vip_d < 0xffff && foe_d < vip_d && manhattan(eu.x as usize, eu.y as usize, vx, vy) <= 11 {
                                sc += if kills { 2_400.0 } else { 1_250.0 };
                            }
                        }
                    }
                }
                if !kills && !allow_risky_breach && (style == PolicyStyle::Phalanx || is_bait || is_regroup) {
                    if attackers >= 2 && ((o.hp as f32) - eff_dmg < (mh as f32) * 0.42) {
                        sc -= 1_650.0;
                    }
                }
                if kills {
                    let (dmg_wo, _, atk_wo) = estimate_cell_damage(st, sim, tm, slot, tx, ty, es);
                    if lethal && (dmg_wo as f32) < (o.hp as f32) * (if vip { 0.50 } else { 0.85 }) {
                        sc += if vip { 15_000.0 } else { 4_400.0 };
                    }
                    if vip && !is_escape && atk_wo == 0 {
                        sc += 2_200.0; // Refund single-attacker penalty + reward 100% zero-threat VIP kill finisher!
                    }
                    let wins_now = alive_enemies.len() <= 1 || (es == ctx.boss_slot && !inp.rout_victory_only);
                    sc += if wins_now { 6_500.0 } else { 1_450.0 };
                    if es == ctx.boss_slot && is_boss_strike {
                        sc += 3_600.0;
                    }
                } else if is_boss_strike && es == ctx.boss_slot {
                    sc += 1_450.0 + (dmg as f32) * 0.90;
                } else if is_farm && es == ctx.sandbag_slot {
                    sc += (if vip { 1_250.0 } else { 720.0 }) - (dmg as f32) * 0.55;
                } else {
                    sc += 240.0 + (dmg as f32) * 0.38;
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
                    let protected_defect = ctx.rem_turns > 3
                        && inp.duels.iter().any(|d| {
                            d.is_defect && d.enemy_slot == es && sim.units[d.ally_slot as usize].status == status::FIELD
                        });
                    if protected_defect {
                        continue;
                    }
                    let protected_sb = is_farm && (es == ctx.sandbag_slot || alive_enemies.len() <= 1);
                    if protected_sb && (kills || (eo.hp as i32) - est_dmg < 160) {
                        continue;
                    }
                    let raw_exp = combat_exp(true, o.level, eo.level, kills, es) as i32;
                    let eo_mhp = max_hp(eo).max(1) as f32;
                    let missing_r = 1.0 - (eo.hp as f32) / eo_mhp;
                    let foe_on_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
                    let mut sc = pos_sc + vip_pos_adj + act_prog_bonus + (raw_exp as f32) * 22.0 * w_exp + (est_dmg as f32) * 0.50 - (TACTIC_MP[tid as usize] as f32) * 2.2;
                    if !protected_sb {
                        sc += missing_r * 950.0;
                        if es == uctx.focus_slot {
                            sc += 950.0;
                            if !kills && foe_on_rec && !is_farm {
                                sc += 420.0;
                            }
                        } else if !kills && foe_on_rec && !is_farm && (est_dmg as f32) < eo_mhp * 0.22 && (eu.flags & unit_flag::CONFUSED) == 0 {
                            sc -= 360.0;
                        }
                    }
                    if kills {
                        sc += 1_350.0;
                    }
                    if uctx.vip_threateners.contains(&es) && !vip {
                        sc += 950.0;
                    }
                    if is_boss_strike && es == ctx.boss_slot {
                        sc += 1_350.0;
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
                let nf = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    let eu = &sim.units[es as usize];
                    if (eu.flags & unit_flag::CONFUSED) != 0 && !is_farm {
                        continue;
                    }
                    let eo = sim.officer_of(es);
                    let threat_val = ((eo.force as f32) + (eo.lead as f32)) * 5.5
                        + if eo.hp >= 600 { 420.0 } else { 0.0 };
                    let mut sc = pos_sc + vip_pos_adj + act_prog_bonus + 8.0 * 22.0 * w_exp + threat_val - (TACTIC_MP[tid as usize] as f32) * 1.8;
                    if uctx.vip_threateners.contains(&es) || is_escape {
                        sc += 1_250.0;
                    }
                    if crate::engine::ai::on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize) && !is_farm {
                        sc += 450.0; // Confusing fort defenders disables counterattacks for safe 0-item melee focus-fire!
                    }
                    if es == ctx.boss_slot {
                        sc += if ctx.hold_boss_cleanup || ctx.boss_actively_charging { 1_650.0 } else { 1_150.0 };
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
            } else if (21..=29).contains(&tid) {
                let hkind = heal_kind(tid);
                let na = units_in_range_into(st, sim, slot, p | 0x80, tx, ty, true, None, &mut range_buf);
                let exp_gain = if is_band || is_supply { 12 } else { 8 };
                let est_heal_cap = ((p as f32 + 1.0) * 600.0) + ((o.level as f32 * o.intel as f32) / 20.0);
                for ai in 0..na {
                    let aslot = range_buf[ai];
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
                    } else if is_support || is_regroup || is_farm {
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
                        && (ctx.nearby_enemies > 0 || prog >= 0);
                    let can_idle_support = is_farm
                        || vip_safe_support
                        || ((is_band || is_supply)
                            && !ctx.pace_tight
                            && !is_escape
                            && !lethal
                            && (prog > 0 || (!ctx.hold_boss_cleanup && !is_boss_strike && ctx.nearby_enemies > 0)));
                    if !useful_hp && !useful_cure && !can_idle_support {
                        continue;
                    }
                    let mut sc = pos_sc
                        + (if vip { vip_pos_adj } else { 0.0 })
                        + act_prog_bonus
                        + (if can_idle_support && prog > 0 { (prog as f32) * prog_mult } else { 0.0 })
                        + (exp_gain as f32) * (if is_farm { 28.0 } else if useful_hp || useful_cure { 22.0 } else if vip_safe_support { 20.0 } else { 14.0 }) * w_exp
                        - (TACTIC_MP[tid as usize] as f32) * 1.4;
                    if vip_safe_support {
                        sc += 180.0; // Zero-risk VIP morale/heal support EXP inside the escort pocket!
                    }
                    if useful_hp {
                        let eff_heal = a_missing.min(est_heal_cap);
                        let heal_w = if a_vip { 2.2 } else if is_support || is_regroup { 1.1 } else { 0.65 };
                        sc += eff_heal * heal_w + if a_ratio < 0.48 { 1_650.0 } else if is_support || a_vip { 360.0 } else { 120.0 };
                        if a_danger {
                            sc += if a_vip { 4_200.0 } else if is_support || is_regroup { 1_650.0 } else { 850.0 };
                        }
                    }
                    if useful_cure {
                        sc += if (au.flags & unit_flag::CONFUSED) != 0 { 1_200.0 } else { 280.0 };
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
                        } else if a_ratio < 0.55 || (a_vip && a_ratio < 0.74) {
                            urgent_cnt += 1;
                        }
                    }
                    if (hkind & 2) != 0 && ((au.flags & unit_flag::CONFUSED) != 0 || au.morale < 65) {
                        total_heal_val += 340.0;
                        if (au.flags & unit_flag::CONFUSED) != 0 {
                            urgent_cnt += 1;
                        }
                    }
                }
                let can_farm_area = is_farm && !ctx.pace_tight && !is_boss_strike && !is_escape;
                if urgent_cnt > 0 || total_heal_val > 250.0 || can_farm_area {
                    let sc = pos_sc + act_prog_bonus + 8.0 * 26.0 * w_exp + total_heal_val + (urgent_cnt as f32) * 950.0 - (TACTIC_MP[tid as usize] as f32) * 1.1;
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
                        let au = &sim.units[aslot as usize];
                        let ao = sim.officer_of(aslot);
                        if !heal_useful(spec.kind, ao, au.morale, (au.flags & unit_flag::CONFUSED) != 0) {
                            continue;
                        }
                        let a_mhp = max_hp(ao).max(1) as f32;
                        let a_missing = (a_mhp - ao.hp as f32).max(0.0);
                        let a_ratio = (ao.hp as f32) / a_mhp;
                        let a_vip = ctx.is_vip(aslot);
                        let a_danger = uctx.role_plan.is_in_danger(aslot, ao.hp, a_vip);
                        let thresh = if a_vip { 0.80 } else if is_regroup { 0.62 } else { 0.54 };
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
        if !book_items.is_empty() && !is_escape {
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
                    let protected_defect = ctx.rem_turns > 3
                        && inp.duels.iter().any(|d| {
                            d.is_defect && d.enemy_slot == es && sim.units[d.ally_slot as usize].status == status::FIELD
                        });
                    if protected_defect {
                        continue;
                    }
                    let protected_sb = is_farm && (es == ctx.sandbag_slot || alive_enemies.len() <= 1);
                    if protected_sb && eo.hp < 450 {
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

/// Picks the best shared focus-fire enemy slot for coordinated burst kills!
pub fn pick_focus_target(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    our_slots: &[u8],
    vip_threateners: &[u8],
    style: PolicyStyle,
) -> u8 {
    if style == PolicyStyle::SafeFarm {
        return NONE;
    }
    if style == PolicyStyle::BossStrike && ctx.boss_slot != NONE && sim.units[ctx.boss_slot as usize].status == status::FIELD {
        return ctx.boss_slot;
    }
    let mut best_slot = NONE;
    let mut best_sc = -1e9f32;
    for es in PLAYER_SLOTS..UNIT_SLOTS {
        let eu = &sim.units[es];
        if eu.status != status::FIELD {
            continue;
        }
        if inp.duels.iter().any(|d| {
            d.is_defect && d.enemy_slot == es as u8 && sim.units[d.ally_slot as usize].status == status::FIELD
        }) {
            continue;
        }
        let eo = sim.officer_of(es as u8);
        let mut nearby_ours = 0i32;
        let mut min_d = 99usize;
        for &os in our_slots {
            let ou = &sim.units[os as usize];
            if ou.status != status::FIELD || (ou.flags & unit_flag::ACTED) != 0 {
                continue;
            }
            let d = manhattan(ou.x as usize, ou.y as usize, eu.x as usize, eu.y as usize);
            if d < min_d {
                min_d = d;
            }
            if d <= 6 {
                nearby_ours += 1;
            }
        }
        if min_d > 7 {
            continue;
        }
        let mhp = max_hp(eo).max(1) as f32;
        let missing_r = 1.0 - (eo.hp as f32) / mhp;
        let mut sc = missing_r * 1_600.0 + (nearby_ours as f32) * 260.0 - (min_d as f32) * 140.0 - (eo.hp as f32) * 0.25;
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

/// Builds a fast, clean sequential seed team plan for a given `PolicyStyle` (flank_escape=true by default).
pub fn generate_seed_plan(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
) -> Vec<DirectAction> {
    generate_seed_plan_with_escape(inp, base_sim, ctx, style, sc_buf, true)
}

/// Builds a sequential seed team plan with selectable ESCAPE corridor mode (`flank_escape = true` uses 0..=14
/// threat-flanking Dijkstra; `false` uses raw shortest-path Direct Sprint Dijkstra).
pub fn generate_seed_plan_with_escape(
    inp: &PlannerInput,
    base_sim: &SimState,
    ctx: &BattleCtx,
    style: PolicyStyle,
    sc_buf: &mut AiScratch,
    flank_escape: bool,
) -> Vec<DirectAction> {
    let st = &inp.st;
    let mut sim = base_sim.clone();
    let our_slots = get_actable_ours(st, &sim);
    if our_slots.is_empty() {
        return Vec::new();
    }

    let enemy_slots = get_alive_enemies(&sim);
    let tm = compute_threat_map(st, &sim, &enemy_slots);

    // Primary navigation goals
    let goals: Vec<(usize, usize)> = if style == PolicyStyle::Escape && !inp.escape_coords.is_empty() {
        inp.escape_coords.iter().map(|&(x, y)| (x as usize, y as usize)).collect()
    } else if style == PolicyStyle::RegroupVip
        && ctx.leader_slot != NONE
        && sim.units[ctx.leader_slot as usize].status == status::FIELD
    {
        let lu = &sim.units[ctx.leader_slot as usize];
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
    } else if style == PolicyStyle::BossStrike && ctx.boss_slot != NONE && sim.units[ctx.boss_slot as usize].status == status::FIELD {
        let bu = &sim.units[ctx.boss_slot as usize];
        vec![(bu.x as usize, bu.y as usize)]
    } else if enemy_slots.is_empty() && !inp.ambushes.is_empty() {
        let mut cells = Vec::new();
        for az in &inp.ambushes {
            for y in (az.y1 as usize)..=(az.y2 as usize).min(st.height.saturating_sub(1)) {
                for x in (az.x1 as usize)..=(az.x2 as usize).min(st.width.saturating_sub(1)) {
                    cells.push((x, y));
                }
            }
        }
        cells
    } else {
        enemy_slots
            .iter()
            .filter(|&&es| !(style == PolicyStyle::SafeFarm && es == ctx.sandbag_slot && enemy_slots.len() > 1))
            .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
            .collect()
    };

    let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    let mut rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    let want_rec_maps = style == PolicyStyle::RegroupHeal || ctx.total_team_hp_items <= 2;
    let safe_rec: Vec<(usize, usize)> = if want_rec_maps && !ctx.all_rec_coords.is_empty() {
        let mut r0: Vec<(usize, usize)> = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(rx, ry)| tm.cell_enemy_count[ry * st.width + rx] == 0)
            .collect();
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

    // Active switch (drawbridge/gate) assignment respecting who_officer
    let active_switch_rec = inp.treasures.iter().find(|tr| tr.is_switch);
    let active_switch = active_switch_rec.map(|tr| (tr.x as usize, tr.y as usize));
    let mut switch_slot = NONE;
    let mut switch_dist_map: Option<Vec<u16>> = None;
    if let (Some(tr), Some((swx, swy))) = (active_switch_rec, active_switch) {
        let mut best_d = 999usize;
        for &s in &our_slots {
            let u = &sim.units[s as usize];
            let oid = u.officer as usize;
            let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
            if tr.who_officer != NONE_U16 && tr.who_officer != my_id {
                continue;
            }
            if tr.who_officer == NONE_U16 && ctx.is_vip(s) {
                continue;
            }
            let d = manhattan(u.x as usize, u.y as usize, swx, swy);
            if d < best_d {
                best_d = d;
                switch_slot = s;
            }
        }
        if switch_slot != NONE {
            let mt = sim.move_type_of(&sim.units[switch_slot as usize]);
            switch_dist_map = Some(distance_map_to(st, &[(swx, swy)], mt, false, None));
        }
    }

    // Threat-weighted escape corridor map for VIP in ESCAPE mode (flanking vs direct shortest-path sprint!)
    let vip_escape_extra: Option<Vec<u8>> = if flank_escape && style == PolicyStyle::Escape && !goals.is_empty() {
        Some(build_escape_threat_cost(inp, &sim, &ctx.ambush_cells, &tm, &enemy_slots, &goals, ctx.total_team_hp_items == 0))
    } else {
        None
    };

    for &s in &our_slots {
        let mt = sim.move_type_of(&sim.units[s as usize]);
        if goal_maps[mt].is_none() && !goals.is_empty() {
            let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goals, mt, false, vip_escape_extra.as_deref());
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
    let escort_center = compute_vip_rear_anchor(st, &sim, ctx, &tm, &our_slots, &enemy_slots);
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
        if vip_hp_ratio >= 0.72 && style != PolicyStyle::Escape && style != PolicyStyle::RegroupHeal {
            'vip_kill_chk: for &es in &enemy_slots {
                if inp.duels.iter().any(|d| d.is_defect && d.enemy_slot == es && sim.units[d.ally_slot as usize].status == status::FIELD) {
                    continue;
                }
                let eu = &sim.units[es as usize];
                if manhattan(lu.x as usize, lu.y as usize, eu.x as usize, eu.y as usize) <= l_mp + 1 {
                    let eo = sim.officer_of(es);
                    let dmg = physical_damage(l_atk, defence_power(eo, eu.morale, &st.items), lo.cls, eo.cls, sim.terrain_at(st, eu.x as usize, eu.y as usize), eo.hp, false);
                    if dmg >= eo.hp {
                        // Only promote VIP turn order if an adjacent tile has ZERO remaining threats after kill!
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

    let vip_esc_d = if style == PolicyStyle::Escape && ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &sim.units[ctx.leader_slot as usize];
        let vmt = sim.move_type_of(lu);
        goal_maps[vmt].as_deref().map_or(0xffffu16, |gm| gm[lu.y as usize * st.width + lu.x as usize])
    } else {
        0xffffu16
    };
    let vip_needs_heal_first = (vip_hp_ratio < 0.72 || (ctx.leader_slot != NONE && role_plan.is_in_danger(ctx.leader_slot, vip_live_hp, true)))
        && style != PolicyStyle::Escape;
    let vip_farm_first = style == PolicyStyle::SafeFarm && vip_hp_ratio >= 0.68 && !vip_needs_heal_first;
    let mut ordered = our_slots.clone();
    ordered.sort_by_key(|&s| {
        let o = sim.officer_of(s);
        let vip = ctx.is_vip(s);
        let is_healer = o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY;
        let is_b = role_plan.is_breacher(s);
        if enemy_slots.is_empty() && !inp.ambushes.is_empty() {
            // Let non-matching blockers vacate first, then matching officer enters!
            let oid = sim.units[s as usize].officer as usize;
            let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
            let matches = inp.ambushes.iter().any(|az| az.officer == NONE_U16 || az.officer == my_id);
            (if matches { 2u8 } else { 0u8 }, 0u16, s)
        } else if style == PolicyStyle::Escape {
            if vip {
                (1u8, 0u16, s)
            } else {
                let u = &sim.units[s as usize];
                let mt = sim.move_type_of(u);
                let my_d = goal_maps[mt].as_deref().map_or(0xffffu16, |gm| gm[u.y as usize * st.width + u.x as usize]);
                if vip_esc_d < 0xffff && my_d < vip_esc_d {
                    (0u8, my_d, s) // Zipper unblock: closest-to-exit vanguard vacates narrow passes BEFORE VIP moves!
                } else {
                    (2u8, my_d, s) // Rearguard moves AFTER VIP to fill behind and ZOC-screen pursuers!
                }
            }
        } else if vip_needs_heal_first && is_healer {
            (0u8, 0u16, s)
        } else if vip && (vip_farm_first || (vip_has_safe_kill && !vip_needs_heal_first)) {
            (0u8, 0u16, s)
        } else if vip {
            (3u8, 0u16, s)
        } else if is_b {
            (1u8, 0u16, s)
        } else if is_healer {
            (4u8, 0u16, s)
        } else {
            (2u8, 0u16, s)
        }
    });

    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut actions = Vec::with_capacity(ordered.len());

    for &s in &ordered {
        if sim.units[s as usize].status != status::FIELD {
            continue;
        }
        // Keep VIP live coordinates/HP & dynamic focus target updated after each unit acts!
        if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
            let lu = &sim.units[ctx.leader_slot as usize];
            let lo = sim.officer_of(ctx.leader_slot);
            vip_pos = Some((lu.x as usize, lu.y as usize));
            vip_hp_ratio = (lo.hp as f32) / (max_hp(lo).max(1) as f32);
        }
        let focus_slot = if role_plan.focus_target != NONE && sim.units[role_plan.focus_target as usize].status == status::FIELD {
            role_plan.focus_target
        } else {
            pick_focus_target(inp, &sim, ctx, &ordered, &role_plan.vip_pursuers, style)
        };
        let mt = sim.move_type_of(&sim.units[s as usize]);
        let uctx = UnitGenCtx {
            goal_dist: goal_maps[mt].as_deref(),
            rec_dist: rec_maps[mt].as_deref(),
            switch_dist: if s == switch_slot { switch_dist_map.as_deref() } else { None },
            switch_target: if s == switch_slot { active_switch } else { None },
            escort_center,
            vip_pos,
            vip_hp_ratio,
            vip_front_dist,
            bait_slot,
            focus_slot,
            vip_threateners: &role_plan.vip_pursuers,
            role_plan: &role_plan,
        };
        let cands = generate_unit_candidates(inp, &sim, ctx, &tm, style, s, &uctx, &mut grid_buf, 4);
        let best = if let Some(first) = cands.first() {
            first.action
        } else {
            let u = &sim.units[s as usize];
            DirectAction { slot: s, dest_x: u.x, dest_y: u.y, kind: DirectKind::Wait, id: 0, target: NONE }
        };
        let (_, left) = execute_direct_unit(st, &mut sim, sc_buf, &best);
        for &ls in left.as_slice() {
            unit_leaves(st, &mut sim, ls);
        }
        actions.push(best);
    }
    actions
}
