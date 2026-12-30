//! Dynamic per-unit tactical role assignment and shared squad geometry (100% general, zero hardcoding).
//!
//! Roles:
//!   - Vip      : defeat-condition unit (screened behind breachers in combat, safe corridor in ESCAPE, safe EXP finishers)
//!   - Breacher : top 1-3 healthy high-durability frontliners (pull passive garrisons via breach_edge_dist, hold castle gates, ZOC-screen VIP)
//!   - BurstDps : ranged units, offensive tacticians, and agile strikers (coordinated focus-fire from safe range)
//!   - Support  : bands, supply wagons, and heal-focused casters (follow breacher_anchor, emergency pre-heal in_danger VIP/tanks)

use crate::engine::hex::{neighbour, SimState};
use crate::engine::rules::*;
use crate::engine::types::*;
use crate::planner::context::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum UnitRole {
    Vip = 0,
    Breacher = 1,
    BurstDps = 2,
    Support = 3,
}

#[derive(Clone, Debug)]
pub struct SquadRolePlan {
    pub roles: [UnitRole; PLAYER_SLOTS],
    pub breacher_mask: u16,
    pub focus_target: u8,
    pub breach_edge_dist: Option<Vec<u16>>,
    pub breach_edge_max_atk: u8,
    pub vip_pursuers: Vec<u8>,
    pub boss_gate_cells: Vec<bool>,
    pub breacher_anchor: Option<(usize, usize)>,
    pub ally_in_dmg: [u16; PLAYER_SLOTS],
    pub ally_max_hit: [u16; PLAYER_SLOTS],
    pub squad_avg_level: f32,
}

impl SquadRolePlan {
    #[inline]
    pub fn role_of(&self, slot: u8) -> UnitRole {
        if (slot as usize) < PLAYER_SLOTS {
            self.roles[slot as usize]
        } else {
            UnitRole::BurstDps
        }
    }

    #[inline]
    pub fn is_breacher(&self, slot: u8) -> bool {
        (slot as usize) < PLAYER_SLOTS && ((self.breacher_mask >> slot) & 1) != 0
    }

    /// Live-HP predictive lethal check: stops double-healing the instant ally #1 heals above danger!
    #[inline]
    pub fn is_in_danger(&self, slot: u8, live_hp: u16, is_vip: bool) -> bool {
        if (slot as usize) >= PLAYER_SLOTS || live_hp == 0 {
            return false;
        }
        let in_dmg = self.ally_in_dmg[slot as usize] as f32;
        if in_dmg <= 0.0 {
            return false;
        }
        let max_hit = self.ally_max_hit[slot as usize] as f32;
        let hp = live_hp as f32;
        let thresh = if is_vip { 0.62 } else { 0.88 };
        in_dmg >= hp * thresh || (is_vip && max_hit * 1.45 >= hp)
    }
}

pub fn build_squad_role_plan(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    tm: &ThreatMap,
    style: PolicyStyle,
    our_slots: &[u8],
    enemy_slots: &[u8],
    goal_dist_for_vip: Option<&[u16]>,
) -> SquadRolePlan {
    let st = &inp.st;
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let is_escape = style == PolicyStyle::Escape;
    let is_farm = style == PolicyStyle::SafeFarm;
    let is_bait = style == PolicyStyle::BaitSafe;
    let is_regroup = style == PolicyStyle::RegroupHeal;
    let is_boss_strike = style == PolicyStyle::BossStrike;

    let mut roles = [UnitRole::BurstDps; PLAYER_SLOTS];
    let mut breacher_mask = 0u16;
    let mut front_cands: Vec<(u8, f32, f32)> = Vec::new();
    let mut castable = [0u8; TACTIC_COUNT];

    let mut lv_sum = 0.0f32;
    let mut lv_cnt = 0.0f32;
    for &s in our_slots {
        let u = &sim.units[s as usize];
        if u.status != status::FIELD {
            continue;
        }
        let o = sim.officer_of(s);
        lv_sum += o.level as f32;
        lv_cnt += 1.0;

        if ctx.is_vip(s) {
            roles[s as usize] = UnitRole::Vip;
            continue;
        }
        let mhp = max_hp(o).max(1) as f32;
        let hp_r = (o.hp as f32) / mhp;
        let is_band = o.cls == CLASS_BAND;
        let is_supply = o.cls == CLASS_SUPPLY;
        let atk_range = CLASS_RANGE[o.cls as usize];
        let cn = castable_tactics_into(o, u.mp, &st.learn, &mut castable);
        let has_heal_cast = castable[..cn].iter().any(|&t| t >= 21 && (heal_kind(t) & 1) != 0);
        let has_off_cast = castable[..cn].iter().any(|&t| t <= 14);

        if is_band || is_supply || (o.cls == CLASS_SORCERER && has_heal_cast && !has_off_cast) {
            roles[s as usize] = UnitRole::Support;
            continue;
        }
        let is_melee = atk_range == 0 || atk_range == 1;
        let def = defence_power(o, u.morale, &st.items) as f32;
        let atk = attack_power(o, u.morale, &st.items) as f32;
        if !is_melee || (o.cls == CLASS_SORCERER && has_off_cast) {
            roles[s as usize] = if has_heal_cast && !has_off_cast {
                UnitRole::Support
            } else {
                UnitRole::BurstDps
            };
            continue;
        }
        let is_counter = CLASS_ATTACK_TYPE[o.cls as usize] == 0;
        let tank_sc = (o.hp as f32) * 0.75 + def * 2.6 + atk * 0.65 + if is_counter { 200.0 } else { 0.0 };
        front_cands.push((s, tank_sc, hp_r));
        roles[s as usize] = UnitRole::BurstDps;
    }
    let squad_avg_level = if lv_cnt > 0.0 { lv_sum / lv_cnt } else { 1.0 };

    front_cands.sort_by(|a, b| {
        let ah = a.2 >= 0.56;
        let bh = b.2 >= 0.56;
        bh.cmp(&ah).then_with(|| b.1.total_cmp(&a.1))
    });

    let desired_breachers = if is_escape {
        front_cands.len().min(((front_cands.len() * 65 + 99) / 100).max(2))
    } else if our_slots.len() >= 10 {
        front_cands.len().min(3)
    } else if our_slots.len() >= 5 {
        front_cands.len().min(2)
    } else {
        front_cands.len().min(1)
    };

    for (i, &(slot, _, hp_r)) in front_cands.iter().take(desired_breachers).enumerate() {
        if hp_r >= 0.42 || i == 0 {
            roles[slot as usize] = UnitRole::Breacher;
            breacher_mask |= 1u16 << slot;
        }
    }

    // 1b) Predictive incoming damage map for live-HP emergency pre-healing (saves VIP & tanks BEFORE one-shot!)
    let mut ally_in_dmg = [0u16; PLAYER_SLOTS];
    let mut ally_max_hit = [0u16; PLAYER_SLOTS];
    for s in 0..PLAYER_SLOTS {
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        let (in_dmg, max_hit, _) = estimate_cell_damage(st, sim, tm, s as u8, u.x as usize, u.y as usize, NONE);
        ally_in_dmg[s] = in_dmg.min(u16::MAX as i32) as u16;
        ally_max_hit[s] = max_hit.min(u16::MAX as i32) as u16;
    }

    // 2) Breacher centroid anchor (keeps SUPPORT units right behind the assault line)
    let mut breacher_anchor = None;
    if breacher_mask != 0 {
        let mut bx = 0usize;
        let mut by = 0usize;
        let mut cnt = 0usize;
        for &s in our_slots {
            if ((breacher_mask >> s) & 1) != 0 && sim.units[s as usize].status == status::FIELD {
                bx += sim.units[s as usize].x as usize;
                by += sim.units[s as usize].y as usize;
                cnt += 1;
            }
        }
        if cnt > 0 {
            breacher_anchor = Some((bx / cnt, by / cnt));
        }
    }

    // 3) VIP pursuers list (sorted by urgency: enemies in or near 1-turn strike range of VIP)
    let mut vip_pursuers = Vec::new();
    let lu = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
        Some(&sim.units[ctx.leader_slot as usize])
    } else {
        None
    };
    if let Some(lu) = lu {
        let mut pairs: Vec<(i32, u8)> = Vec::new();
        for &es in enemy_slots {
            let eu = &sim.units[es as usize];
            if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
                continue;
            }
            let eo = sim.officer_of(es);
            let d = manhattan(lu.x as usize, lu.y as usize, eu.x as usize, eu.y as usize);
            let reach = (if eu.mode == ai_mode::HOLD { 0 } else { move_points(eo, &st.items) as usize })
                + if CLASS_RANGE[eo.cls as usize] >= 2 { 2 } else { 1 };
            if d <= (reach + 2).max(7) {
                let prio = (d as i32) - if d <= reach { 3 } else { 0 };
                pairs.push((prio, es));
            }
        }
        pairs.sort_by_key(|x| x.0);
        for (_, es) in pairs.into_iter().take(5) {
            vip_pursuers.push(es);
        }
    }

    // 4) Shared focus-fire target (maximizes coordinated burst deletion across BREACHER + BURST_DPS)
    // In SafeFarm Phase A (non_sb_foes > 0), focus-fire mooks at 100% combat strength while protecting sandbag & boss!
    let non_sb_foes = enemy_slots
        .iter()
        .filter(|&&es| es != ctx.sandbag_slot && !(!inp.rout_victory_only && es == ctx.boss_slot))
        .count();
    let farm_sweep = is_farm && non_sb_foes > 0;
    let mut focus_target = NONE;
    if !enemy_slots.is_empty() && (!is_farm || farm_sweep) {
        let mut best_sc = -1e9f32;
        let vip_gd = lu.and_then(|u| goal_dist_for_vip.map(|gd| gd[u.y as usize * w + u.x as usize])).unwrap_or(0xffff);
        for &es in enemy_slots {
            if farm_sweep && (es == ctx.sandbag_slot || (!inp.rout_victory_only && es == ctx.boss_slot)) {
                continue;
            }
            let eu = &sim.units[es as usize];
            if eu.status != status::FIELD {
                continue;
            }
            if inp.duels.iter().any(|d| {
                (d.is_defect || d.is_map_unlock)
                    && d.enemy_slot == es
                    && sim.units[d.ally_slot as usize].status == status::FIELD
            }) {
                continue;
            }
            let eo = sim.officer_of(es);
            let em = max_hp(eo).max(1) as f32;
            let missing_r = (1.0f32 - (eo.hp as f32) / em).max(0.0f32);
            let e_def = defence_power(eo, eu.morale, &st.items);
            let e_terr = sim.terrain_at(st, eu.x as usize, eu.y as usize);
            let mut allies_in_reach = 0i32;
            let mut min_ally_d = 99usize;
            let mut sum_reach_dmg = 0i32;
            for &os in our_slots {
                if ctx.is_vip(os) {
                    continue;
                }
                let ou = &sim.units[os as usize];
                if ou.status != status::FIELD {
                    continue;
                }
                let oo = sim.officer_of(os);
                if oo.cls == CLASS_BAND || oo.cls == CLASS_SUPPLY {
                    continue;
                }
                let d = manhattan(ou.x as usize, ou.y as usize, eu.x as usize, eu.y as usize);
                if d < min_ally_d {
                    min_ally_d = d;
                }
                let r = (move_points(oo, &st.items) as usize) + if CLASS_RANGE[oo.cls as usize] >= 2 { 2 } else { 1 };
                if d <= r {
                    allies_in_reach += 1;
                    if CLASS_RANGE[oo.cls as usize] != NONE {
                        let atk = attack_power(oo, ou.morale, &st.items);
                        let est = physical_damage(atk, e_def, oo.cls, eo.cls, e_terr, eo.hp, false) as i32;
                        sum_reach_dmg += est;
                    }
                }
            }
            let killable_this_turn = allies_in_reach >= 1 && sum_reach_dmg >= (eo.hp as i32);
            let mut fs = (allies_in_reach as f32) * 260.0 + missing_r * 1_450.0 - (min_ally_d as f32) * 110.0;
            if killable_this_turn && (eu.flags & unit_flag::CONFUSED) == 0 {
                fs += if eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT { 2_250.0 } else { 1_450.0 };
            }
            if eo.hp <= 600 {
                fs += 260.0;
            }
            if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == CLASS_SORCERER {
                fs += 320.0;
            }
            if vip_pursuers.contains(&es) {
                fs += 950.0;
            }
            if is_boss_strike && es == ctx.boss_slot {
                fs += 1_400.0;
            }
            if es == ctx.boss_slot && ctx.boss_on_rec && enemy_slots.len() <= 4 {
                fs += 850.0;
            }
            if is_escape {
                if let Some(lu) = lu {
                    let d_vip = manhattan(eu.x as usize, eu.y as usize, lu.x as usize, lu.y as usize);
                    let foe_gd = goal_dist_for_vip.map_or(0xffff, |gd| gd[eu.y as usize * w + eu.x as usize]);
                    if d_vip <= 5 {
                        fs += 650.0;
                    }
                    if foe_gd <= vip_gd.saturating_add(1) {
                        fs += 850.0; // Physically blocking exit corridor!
                    }
                }
            }
            if eu.mode == ai_mode::HOLD && ctx.nearby_charging_enemies > 0 {
                fs -= 450.0;
            }
            if (eu.flags & unit_flag::CONFUSED) != 0 {
                fs -= 320.0;
            }
            if fs > best_sc {
                best_sc = fs;
                focus_target = es;
            }
        }
    }

    // 5) Generalized breach pull-edge map for BREACHERs (multi-unit passive garrison pull only; NEVER during boss cleanup!)
    let mut breach_edge_dist = None;
    let mut breach_edge_max_atk = 1u8;
    let want_pull_edge = !is_escape
        && !is_regroup
        && (!is_farm || farm_sweep)
        && !is_boss_strike
        && !ctx.hold_boss_cleanup
        && enemy_slots.len() >= 3
        && (is_bait || ctx.nearby_charging_enemies == 0);
    if want_pull_edge && breacher_mask != 0 {
        if let Some(&(primary_b, _, _)) = front_cands.first() {
            let b_mt = sim.move_type_of(&sim.units[primary_b as usize]);
            let mut edge1: Vec<(usize, usize)> = Vec::new();
            let mut edge2: Vec<(usize, usize)> = Vec::new();
            for y in 0..h {
                let row = y * w;
                for x in 0..w {
                    let idx = row + x;
                    let cnt = tm.cell_enemy_count[idx];
                    if cnt != 1 && cnt != 2 {
                        continue;
                    }
                    if move_cost(b_mt, st.terrain[idx]) >= 100 {
                        continue;
                    }
                    if ctx.ambush_cells[idx] && enemy_slots.len() >= 2 {
                        continue;
                    }
                    let occ = sim.unit_at[idx];
                    if occ != NONE && !side_of(occ) {
                        continue;
                    }
                    if cnt == 1 {
                        edge1.push((x, y));
                    } else {
                        edge2.push((x, y));
                    }
                }
            }
            if !edge1.is_empty() {
                breach_edge_dist = Some(distance_map_to(st, &edge1, b_mt, false, None));
                breach_edge_max_atk = 1;
            } else if !edge2.is_empty() && ctx.nearby_charging_enemies == 0 {
                breach_edge_dist = Some(distance_map_to(st, &edge2, b_mt, false, None));
                breach_edge_max_atk = 2;
            }
        }
    }

    // 6) Recovery-tile OR narrow-choke boss gate tiles for clean breacher rotation
    //    (prevents Support/wounded allies from clogging 1-tile bridges or castle gates like #16 Xuzhou!)
    let mut boss_gate_cells = vec![false; n];
    if !is_escape
        && !is_farm
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
        && (enemy_slots.len() <= 4 || is_boss_strike)
    {
        let bu = &sim.units[ctx.boss_slot as usize];
        let mut passable_adj = 0u8;
        for dir in 0..4usize {
            if let Some((nx, ny)) = neighbour(st, bu.x as usize, bu.y as usize, dir) {
                if move_cost(0, sim.terrain_at(st, nx, ny)) < 100 {
                    passable_adj += 1;
                }
            }
        }
        if ctx.boss_on_rec || passable_adj <= 2 {
            for dir in 0..4usize {
                if let Some((nx, ny)) = neighbour(st, bu.x as usize, bu.y as usize, dir) {
                    boss_gate_cells[ny * w + nx] = true;
                }
            }
        }
    }

    SquadRolePlan {
        roles,
        breacher_mask,
        focus_target,
        breach_edge_dist,
        breach_edge_max_atk,
        vip_pursuers,
        boss_gate_cells,
        breacher_anchor,
        ally_in_dmg,
        ally_max_hit,
        squad_avg_level,
    }
}
