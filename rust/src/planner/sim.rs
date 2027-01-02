//! Full-turn MAIN.EXE simulation stepper + clean Lexicographic evaluator.

use crate::engine::ai::*;
use crate::engine::combat::*;
use crate::engine::hex::*;
use crate::engine::rules::*;
use crate::engine::types::*;
use crate::planner::context::*;

#[derive(Clone, Debug)]
pub struct RolloutState {
    pub sim: SimState,
    pub depth: u8,
    pub won_turn: u8,
    pub won_by_early_exit: bool,
    pub vip_dead_turn: u8,
    pub vip_min_hp_ratio: f32,
    pub dead_ally_mask: u16,
    pub ally_deaths_t1: u8,
    pub items_used: u16,
    pub tactic_books_used: u16,
    pub duel_triggered: bool,
    pub defect_triggered: bool,
    pub switch_activated: bool,
    pub treasure_collected: bool,
    pub ambush_popped: bool,
    pub ambush_popped_turn: u8,
    pub victory_switches_expired: bool,
    pub triggered_switch_mask: u32,
    pub triggered_ambush_mask: u32,
    pub duel_bonus_exp: i32,
    pub enemies_killed: i32,
    pub enemy_hp_bars_removed: f32,
    pub boss_dmg_ratio: f32,
    pub boss_hp_dealt_raw: f32,
    pub weighted_exp_gained: f32,
    pub funnel_exp_gained: f32,
    pub combat_progress: i32,
    pub escape_progress: i32,
    pub end_avg_hp_ratio: f32,
    pub end_terrain_def_avg: f32,
    pub concave_hp_sum: f32,
    pub score: f64,
}

impl RolloutState {
    pub fn from_root(sim: SimState, ctx: &BattleCtx) -> Self {
        let mut vip_min = 1.0f32;
        for &s in &ctx.tracked_ours {
            if ctx.is_vip(s) && sim.units[s as usize].status == status::FIELD {
                let o = sim.officer_of(s);
                let mh = max_hp(o).max(1) as f32;
                vip_min = vip_min.min((o.hp as f32) / mh);
            }
        }
        Self {
            sim,
            depth: 0,
            won_turn: 0,
            won_by_early_exit: false,
            vip_dead_turn: 0,
            vip_min_hp_ratio: vip_min,
            dead_ally_mask: 0,
            ally_deaths_t1: 0,
            items_used: 0,
            tactic_books_used: 0,
            duel_triggered: false,
            defect_triggered: false,
            switch_activated: false,
            treasure_collected: false,
            ambush_popped: false,
            ambush_popped_turn: 0,
            victory_switches_expired: false,
            triggered_switch_mask: 0,
            triggered_ambush_mask: 0,
            duel_bonus_exp: 0,
            enemies_killed: 0,
            enemy_hp_bars_removed: 0.0,
            boss_dmg_ratio: 0.0,
            boss_hp_dealt_raw: 0.0,
            weighted_exp_gained: 0.0,
            funnel_exp_gained: 0.0,
            combat_progress: 0,
            escape_progress: 0,
            end_avg_hp_ratio: ctx.avg_squad_hp_ratio,
            end_terrain_def_avg: 0.0,
            concave_hp_sum: 0.0,
            score: 0.0,
        }
    }
}

fn check_vip_dead(sim: &SimState, ctx: &BattleCtx) -> bool {
    for s in 0..PLAYER_SLOTS {
        if ctx.is_vip(s as u8) && sim.units[s].status != status::FIELD {
            return true;
        }
    }
    false
}

fn check_combat_won(sim: &SimState, inp: &PlannerInput, ctx: &BattleCtx) -> bool {
    if ctx.boss_slot != NONE && !inp.rout_victory_only && sim.units[ctx.boss_slot as usize].status != status::FIELD {
        return true;
    }
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if sim.units[s].status == status::FIELD {
            return false;
        }
    }
    true
}

#[inline]
fn apply_regen_slot(st: &StaticData, sim: &mut SimState, s: usize) {
    let u = sim.units[s];
    let on_field = u.status == status::FIELD;
    let oid = u.officer as usize;
    if !on_field || oid >= sim.officers.len() {
        // 1cb6:7cc8 ALWAYS draws rand(11) then rand(5) for every slot in 0..14 / 15..44, even empty/retreated.
        sim.rng.rand(11);
        sim.rng.rand(5);
        return;
    }
    let o_snap = sim.officers[oid];
    let terr = if (u.x as usize) < st.width && (u.y as usize) < st.height {
        sim.terrain_at(st, u.x as usize, u.y as usize)
    } else {
        0
    };
    let cls12_lv = if o_snap.cls == CLASS_BAND { Some(o_snap.level) } else { None };
    let reg = regenerate(&mut sim.rng, &o_snap, u.morale, true, terr, cls12_lv);
    sim.officers[oid].hp = reg.hp;
    if let Some(m) = reg.morale {
        let mut u_mut = sim.units[s];
        set_morale(&mut sim.rng, &mut u_mut, o_snap.lead, m);
        sim.units[s] = u_mut;
    }
    if reg.band_mp > 0 {
        // 1cb6:7e30..7e76: Band MP aura restores ALL adjacent units regardless of side!
        for dir in 0..4usize {
            if let Some((nx, ny)) = neighbour(st, u.x as usize, u.y as usize, dir) {
                let ns = sim.unit_at(st, nx, ny);
                if ns != NONE && sim.units[ns as usize].status == status::FIELD {
                    let no = sim.officer_of(ns);
                    let cap = max_mp(no).min(255) as u8;
                    let cur = sim.units[ns as usize].mp;
                    sim.units[ns as usize].mp = cur.saturating_add(reg.band_mp).min(cap);
                }
            }
        }
    }
}

/// Exact MAIN.EXE start-of-side recovery & confusion cure:
/// - `player_side = true`: 1cb6:3db2 clears Moved|Acted on 0..44, runs 7cc8 regen on 0..14, then 1cb6:458b tryCure on 0..14.
/// - `player_side = false`: 1cb6:3f5c..3f7d runs 7cc8 regen then 8130 tryCure per slot 15..44.
pub fn run_side_turn_start(st: &StaticData, sim: &mut SimState, player_side: bool) {
    if player_side {
        for s in 0..UNIT_SLOTS {
            sim.units[s].flags &= !(unit_flag::MOVED | unit_flag::ACTED);
            if s < PLAYER_SLOTS {
                apply_regen_slot(st, sim, s);
            }
        }
        for s in 0..PLAYER_SLOTS {
            let oid = sim.units[s].officer as usize;
            let lead = if oid < sim.officers.len() { sim.officers[oid].lead } else { 0 };
            let mut u_mut = sim.units[s];
            try_cure(&mut sim.rng, &mut u_mut, lead);
            sim.units[s] = u_mut;
        }
    } else {
        for s in PLAYER_SLOTS..UNIT_SLOTS {
            apply_regen_slot(st, sim, s);
            let oid = sim.units[s].officer as usize;
            let lead = if oid < sim.officers.len() { sim.officers[oid].lead } else { 0 };
            let mut u_mut = sim.units[s];
            try_cure(&mut sim.rng, &mut u_mut, lead);
            sim.units[s] = u_mut;
        }
    }
}

/// Applies exact MAIN.EXE SET_AI garrison wakeups in-place on existing on-field enemies (ZERO fake clone spawns!).
pub fn apply_wakeups(sim: &mut SimState, wakes: &[WakeupAction]) {
    for w in wakes {
        let s = w.slot as usize;
        if s < UNIT_SLOTS && sim.units[s].status == status::FIELD {
            sim.units[s].flags &= !unit_flag::SCRIPTED;
            sim.units[s].mode = w.mode;
            if w.target_slot != NONE {
                sim.units[s].target = w.target_slot;
            } else if w.tx != NONE && w.ty != NONE {
                sim.units[s].target = NONE;
                sim.units[s].tx = w.tx;
                sim.units[s].ty = w.ty;
            }
        }
    }
}

/// Executes exact MAIN.EXE `HALVE(side, what)` (host.ts:115-125: `hp >>= 1` / `setMorale(morale >> 1)`).
pub fn apply_script_effects(sim: &mut SimState, effect_flags: u8) {
    if effect_flags == 0 {
        return;
    }
    let halve_p_hp = (effect_flags & 3) as usize;
    let halve_p_mor = ((effect_flags >> 2) & 3) as usize;
    let halve_e_hp = ((effect_flags >> 5) & 1) as usize;
    let halve_e_mor = ((effect_flags >> 6) & 1) as usize;
    for _ in 0..halve_p_hp {
        for s in 0..PLAYER_SLOTS {
            if sim.units[s].status == status::FIELD {
                let oid = sim.units[s].officer as usize;
                if oid < sim.officers.len() {
                    sim.officers[oid].hp >>= 1;
                }
            }
        }
    }
    for _ in 0..halve_p_mor {
        for s in 0..PLAYER_SLOTS {
            if sim.units[s].status == status::FIELD {
                let oid = sim.units[s].officer as usize;
                if oid < sim.officers.len() {
                    let lead = sim.officers[oid].lead;
                    let mut u = sim.units[s];
                    let nm = u.morale >> 1;
                    set_morale(&mut sim.rng, &mut u, lead, nm as i32);
                    sim.units[s] = u;
                }
            }
        }
    }
    for _ in 0..halve_e_hp {
        for s in PLAYER_SLOTS..UNIT_SLOTS {
            if sim.units[s].status == status::FIELD {
                let oid = sim.units[s].officer as usize;
                if oid < sim.officers.len() {
                    sim.officers[oid].hp >>= 1;
                }
            }
        }
    }
    for _ in 0..halve_e_mor {
        for s in PLAYER_SLOTS..UNIT_SLOTS {
            if sim.units[s].status == status::FIELD {
                let oid = sim.units[s].officer as usize;
                if oid < sim.officers.len() {
                    let lead = sim.officers[oid].lead;
                    let mut u = sim.units[s];
                    let nm = u.morale >> 1;
                    set_morale(&mut sim.rng, &mut u, lead, nm as i32);
                    sim.units[s] = u;
                }
            }
        }
    }
}

/// Injects scheduled REAL reinforcements during full-battle macro playouts using exact MAIN.EXE `Status.Reserve -> Field`
/// placement whenever `spawn_slots` are known (falling back to synthetic cloning only for legacy inputs).
pub fn inject_reinforcements(st: &StaticData, sim: &mut SimState, rein: &ReinInfo) {
    if rein.effect_flags != 0 {
        apply_script_effects(sim, rein.effect_flags);
    }
    if !rein.wakeups.is_empty() {
        apply_wakeups(sim, &rein.wakeups);
    }
    let mut placed_enemies = 0u8;
    if !rein.spawn_slots.is_empty() {
        let mut coord_i = 0usize;
        let max_r = st.width.max(st.height) as i32;
        for &slot in &rein.spawn_slots {
            let s = slot as usize;
            if s < PLAYER_SLOTS || s >= UNIT_SLOTS || sim.units[s].status != status::RESERVE {
                coord_i += 1;
                continue;
            }
            let u0 = sim.units[s];
            let mut bx = u0.x as usize;
            let mut by = u0.y as usize;
            if bx >= st.width || by >= st.height {
                if let Some(&(cx, cy)) = rein.spawn_coords.get(coord_i) {
                    bx = cx as usize;
                    by = cy as usize;
                }
            }
            coord_i += 1;
            if bx >= st.width || by >= st.height {
                continue;
            }
            let mt = CLASS_MOVE_TYPE[sim.officer_of(slot).cls as usize] as usize;
            let mut placed: Option<(usize, usize)> = if sim.unit_at(st, bx, by) == NONE
                && move_cost(mt, sim.terrain_at(st, bx, by)) < 100
            {
                Some((bx, by))
            } else {
                None
            };
            if placed.is_none() {
                'ring: for r in 1..max_r {
                    for dy in -r..=r {
                        for dx in -r..=r {
                            if dx.abs() + dy.abs() != r {
                                continue;
                            }
                            let nx = bx as i32 + dx;
                            let ny = by as i32 + dy;
                            if st.in_bounds(nx, ny)
                                && sim.unit_at(st, nx as usize, ny as usize) == NONE
                                && move_cost(mt, sim.terrain_at(st, nx as usize, ny as usize)) < 100
                            {
                                placed = Some((nx as usize, ny as usize));
                                break 'ring;
                            }
                        }
                    }
                }
            }
            if let Some((px, py)) = placed {
                let u = &mut sim.units[s];
                u.x = px as u8;
                u.y = py as u8;
                u.status = status::FIELD;
                u.flags |= unit_flag::VISIBLE;
                u.flags &= !(unit_flag::MOVED | unit_flag::ACTED);
                sim.unit_at[py * st.width + px] = slot;
                placed_enemies = placed_enemies.saturating_add(1);
            }
        }
        if placed_enemies >= rein.spawn_count {
            return;
        }
    }
    let rem_spawn = rein.spawn_count.saturating_sub(placed_enemies);
    if rem_spawn == 0 {
        return;
    }
    let alive = get_alive_enemies(sim);
    let mut sum_lv = 0i32;
    let mut sum_f = 0i32;
    let mut sum_l = 0i32;
    let mut sum_i = 0i32;
    let mut avg_cls = 0u8;
    for &es in &alive {
        let eo = sim.officer_of(es);
        sum_lv += eo.level as i32;
        sum_f += eo.force as i32;
        sum_l += eo.lead as i32;
        sum_i += eo.intel as i32;
        avg_cls = eo.cls;
    }
    let cnt = (alive.len() as i32).max(1);
    let syn_lv = (sum_lv / cnt).clamp(1, 99) as u8;
    let syn_f = (sum_f / cnt).clamp(55, 100) as u8;
    let syn_l = (sum_l / cnt).clamp(55, 100) as u8;
    let syn_i = (sum_i / cnt).clamp(45, 100) as u8;

    let mut tiles: Vec<(usize, usize)> = rein
        .spawn_coords
        .iter()
        .filter(|&&(x, y)| (x as usize) < st.width && (y as usize) < st.height)
        .map(|&(x, y)| (x as usize, y as usize))
        .collect();
    if tiles.len() < rem_spawn as usize {
        let (ax, ay) = tiles.first().copied().unwrap_or((st.width / 2, (st.height * 3) / 4));
        let mt = CLASS_MOVE_TYPE[avg_cls as usize] as usize;
        for r in 1..=6i32 {
            for dy in -r..=r {
                for dx in -r..=r {
                    if dx.abs() + dy.abs() != r {
                        continue;
                    }
                    let nx = ax as i32 + dx;
                    let ny = ay as i32 + dy;
                    if !st.in_bounds(nx, ny) {
                        continue;
                    }
                    if move_cost(mt, sim.terrain_at(st, nx as usize, ny as usize)) >= 100 {
                        continue;
                    }
                    tiles.push((nx as usize, ny as usize));
                }
            }
            if tiles.len() >= (rem_spawn as usize) * 2 {
                break;
            }
        }
    }

    let mut spawned = 0u8;
    let mut ti = 0usize;
    for slot in PLAYER_SLOTS..UNIT_SLOTS {
        if spawned >= rem_spawn {
            break;
        }
        if sim.units[slot].status == status::FIELD || sim.units[slot].status == status::RESERVE {
            continue;
        }
        let mut chosen = None;
        while ti < tiles.len() {
            let (cx, cy) = tiles[ti];
            ti += 1;
            if sim.unit_at(st, cx, cy) == NONE {
                chosen = Some((cx, cy));
                break;
            }
        }
        let Some((cx, cy)) = chosen else {
            break;
        };
        let mut off = Officer {
            lead: syn_l,
            force: syn_f,
            intel: syn_i,
            hp: 0,
            cls: avg_cls,
            level: syn_lv,
            exp: 0,
            items: [NONE; 8],
        };
        off.hp = max_hp(&off);
        let oid = sim.officers.len() as u16;
        sim.officers.push(off);
        sim.units[slot] = Unit {
            officer: oid,
            slot: slot as u8,
            x: cx as u8,
            y: cy as u8,
            target: NONE,
            tx: cx as u8,
            ty: cy as u8,
            order: NONE,
            status: status::FIELD,
            flags: unit_flag::VISIBLE,
            mode: ai_mode::ATTACK_NEAREST,
            morale: 85,
            mp: max_mp(&off).min(255) as u8,
        };
        sim.unit_at[cy * st.width + cx] = slot as u8;
        spawned += 1;
    }
}

/// Fires any defeat-triggered SET_AI wakeups / reinforcements (`az.x1 == 255`) when enemy slot `ls` leaves the field.
#[inline]
fn fire_defeat_ambushes(next: &mut RolloutState, inp: &PlannerInput, ls: u8) {
    if (ls as usize) < PLAYER_SLOTS || (ls as usize) >= UNIT_SLOTS {
        return;
    }
    let st = &inp.st;
    let oid = next.sim.units[ls as usize].officer as usize;
    let dead_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
    for (ai_idx, az) in inp.ambushes.iter().enumerate() {
        if ai_idx >= 32 || az.x1 != 255 || ((next.triggered_ambush_mask >> ai_idx) & 1) != 0 {
            continue;
        }
        if az.officer != dead_id {
            continue;
        }
        next.triggered_ambush_mask |= 1u32 << ai_idx;
        if !next.ambush_popped {
            next.ambush_popped = true;
            next.ambush_popped_turn = next.depth;
        }
        // If this defeat trigger executes LEAVE_GROUP (bit 7 = 0x80), ALL sibling LEAVE_GROUP defeat triggers
        // in the same group become inactive immediately (e.g. Eight-Gate formation guards 256..263)!
        if (az.effect_flags & 0x80) != 0 {
            for (bi_idx, bz) in inp.ambushes.iter().enumerate() {
                if bi_idx < 32 && bz.x1 == 255 && (bz.effect_flags & 0x80) != 0 {
                    next.triggered_ambush_mask |= 1u32 << bi_idx;
                }
            }
        } else if !az.wakeups.is_empty() {
            for (bi_idx, bz) in inp.ambushes.iter().enumerate() {
                if bi_idx < 32
                    && bz.x1 == 255
                    && bz.wakeups.len() == az.wakeups.len()
                    && bz.spawn_count == az.spawn_count
                    && bz.wakeups.first().map(|w| w.slot) == az.wakeups.first().map(|w| w.slot)
                {
                    next.triggered_ambush_mask |= 1u32 << bi_idx;
                }
            }
        }
        if az.effect_flags != 0 {
            apply_script_effects(&mut next.sim, az.effect_flags);
            if (az.effect_flags & 16) != 0 {
                next.victory_switches_expired = true;
            }
        }
        if !az.wakeups.is_empty() {
            apply_wakeups(&mut next.sim, &az.wakeups);
        }
        if az.spawn_count > 0 || !az.spawn_slots.is_empty() {
            let amb_rein = ReinInfo {
                turn: 0,
                spawn_count: az.spawn_count,
                spawn_coords: az.spawn_coords.clone(),
                spawn_slots: az.spawn_slots.clone(),
                wakeups: Vec::new(),
                effect_flags: 0,
            };
            inject_reinforcements(st, &mut next.sim, &amb_rein);
        }
    }
}

/// Executes a single player DirectAction on `next` in-place and fires all exact MAIN.EXE scenario triggers
/// (escape exit, ambush spawn, MAP_CHIP switch, treasure, duel/defection, win/VIP-death).
/// Returns `true` if the battle ended immediately (win or VIP death).
pub fn apply_player_action_and_events(
    next: &mut RolloutState,
    act: &DirectAction,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    sc: &mut AiScratch,
) -> bool {
    let st = &inp.st;
    let depth = next.depth;
    let s = act.slot;
    if (s as usize) >= PLAYER_SLOTS || next.sim.units[s as usize].status != status::FIELD {
        return false;
    }
    let pre_item = if act.kind == DirectKind::Item && act.id < 8 {
        next.sim.officer_of(s).items[act.id as usize]
    } else {
        NONE
    };
    let (handled, left) = execute_direct_unit(st, &mut next.sim, sc, act);
    if handled {
        if act.kind == DirectKind::Item && pre_item != NONE {
            if healing_item_spec(pre_item).is_some() {
                next.items_used += 1;
            } else if (0x22..=0x2a).contains(&pre_item) {
                next.tactic_books_used += 1;
            }
        }
        for &ls in left.as_slice() {
            unit_leaves(st, &mut next.sim, ls);
            fire_defeat_ambushes(next, inp, ls);
        }
    }

    // Check scenario events after unit action (8ad2)
    let u_now = next.sim.units[s as usize];
    if u_now.status == status::FIELD {
        let ux = u_now.x as usize;
        let uy = u_now.y as usize;
        let tidx = uy * st.width + ux;

        // Escape exit check
        if ctx.escape_cells[tidx] && ctx.can_trigger_exit(inp, s) {
            next.won_turn = depth;
            next.won_by_early_exit = true;
            return true;
        }
        let oid = u_now.officer as usize;
        let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
        // Real Ambush check: actually spawn ambush enemies once when an eligible ally enters the ambush rectangle!
        if ctx.ambush_cells[tidx] {
            for (ai_idx, az) in inp.ambushes.iter().enumerate() {
                if ai_idx >= 32 || az.x1 == 255 || ((next.triggered_ambush_mask >> ai_idx) & 1) != 0 {
                    continue;
                }
                if u_now.x >= az.x1
                    && u_now.x <= az.x2
                    && u_now.y >= az.y1
                    && u_now.y <= az.y2
                    && (az.officer == NONE_U16 || az.officer == my_id)
                {
                    next.triggered_ambush_mask |= 1u32 << ai_idx;
                    if !next.ambush_popped {
                        next.ambush_popped = true;
                        next.ambush_popped_turn = depth;
                    }
                    if az.effect_flags != 0 {
                        apply_script_effects(&mut next.sim, az.effect_flags);
                        if (az.effect_flags & 16) != 0 {
                            next.victory_switches_expired = true;
                        }
                    }
                    if !az.wakeups.is_empty() {
                        apply_wakeups(&mut next.sim, &az.wakeups);
                    }
                    if az.spawn_count > 0 || !az.spawn_slots.is_empty() {
                        let fallback_coords = if az.spawn_coords.is_empty() {
                            vec![((az.x1.saturating_add(az.x2)) / 2, (az.y1.saturating_add(az.y2)) / 2)]
                        } else {
                            az.spawn_coords.clone()
                        };
                        let amb_rein = ReinInfo {
                            turn: 0,
                            spawn_count: az.spawn_count,
                            spawn_coords: fallback_coords,
                            spawn_slots: az.spawn_slots.clone(),
                            wakeups: Vec::new(),
                            effect_flags: 0,
                        };
                        inject_reinforcements(st, &mut next.sim, &amb_rein);
                    }
                }
            }
        }
        // Real Treasure / MAP_CHIP Switch / Multi-Checkpoint Victory Switch check!
        for (ti_idx, tr) in inp.treasures.iter().enumerate() {
            if tr.x == u_now.x && tr.y == u_now.y && (tr.who_officer == NONE_U16 || tr.who_officer == my_id) {
                if tr.is_switch {
                    next.switch_activated = true;
                    if ti_idx < 32 && ((next.triggered_switch_mask >> ti_idx) & 1) == 0 {
                        next.triggered_switch_mask |= 1u32 << ti_idx;
                        for &(cx, cy, ct) in &tr.map_chips {
                            next.sim.set_terrain_override(st, cx as usize, cy as usize, ct);
                        }
                        if tr.spawn_count > 0 || !tr.spawn_slots.is_empty() {
                            let sw_rein = ReinInfo {
                                turn: 0,
                                spawn_count: tr.spawn_count,
                                spawn_coords: tr.spawn_coords.clone(),
                                spawn_slots: tr.spawn_slots.clone(),
                                wakeups: Vec::new(),
                                effect_flags: 0,
                            };
                            inject_reinforcements(st, &mut next.sim, &sw_rein);
                        }
                        if !next.victory_switches_expired
                            && tr.is_victory_switch
                            && ctx.victory_switch_mask != 0
                            && (next.triggered_switch_mask & ctx.victory_switch_mask) == ctx.victory_switch_mask
                        {
                            next.won_turn = depth;
                            return true;
                        }
                    }
                } else {
                    next.treasure_collected = true;
                }
            }
        }
        // Duel / Defection adjacency check
        for d in &inp.duels {
            if d.ally_slot == s && next.sim.units[d.enemy_slot as usize].status == status::FIELD {
                let eu = next.sim.units[d.enemy_slot as usize];
                if manhattan(ux, uy, eu.x as usize, eu.y as usize) == 1 {
                    if d.is_defect {
                        next.defect_triggered = true;
                    } else {
                        next.duel_triggered = true;
                    }
                    if d.gives_duel_exp {
                        next.duel_bonus_exp += 100;
                        add_exp(st, &mut next.sim, d.ally_slot, 100);
                    }
                    unit_leaves(st, &mut next.sim, d.enemy_slot);
                    for &rs in &d.routs_slots {
                        if (rs as usize) < UNIT_SLOTS && next.sim.units[rs as usize].status == status::FIELD {
                            unit_leaves(st, &mut next.sim, rs);
                        }
                    }
                    if !d.map_chips.is_empty() || d.is_map_unlock {
                        next.switch_activated = true;
                        let other_unlock_left = inp.duels.iter().any(|od| {
                            od.is_map_unlock
                                && od.enemy_slot != d.enemy_slot
                                && next.sim.units[od.enemy_slot as usize].status == status::FIELD
                        });
                        if !other_unlock_left {
                            for &(cx, cy, ct) in &d.map_chips {
                                next.sim.set_terrain_override(st, cx as usize, cy as usize, ct);
                            }
                        }
                    }
                    if d.ends_battle {
                        next.won_turn = depth;
                    }
                }
            }
        }
    }
    if next.won_turn > 0 || check_combat_won(&next.sim, inp, ctx) {
        if next.won_turn == 0 {
            next.won_turn = depth;
        }
        return true;
    }
    if check_vip_dead(&next.sim, ctx) {
        next.vip_dead_turn = depth;
        return true;
    }
    false
}

/// Runs NPCs, exact MAIN.EXE enemy turn start + AI phase, VIP/ally survival tracking, and next player turn regen.
pub fn finish_turn_after_player(
    next: &mut RolloutState,
    pre_bhp: i32,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    sc: &mut AiScratch,
    compute_metrics: bool,
) {
    let st = &inp.st;
    let depth = next.depth;

    // 2) Allied non-controllable NPCs in ascending slot order (aiblob.asm .fill_rest + green-NPC escort exit detection!)
    if next.won_turn == 0 && next.vip_dead_turn == 0 {
        for s_idx in 0..PLAYER_SLOTS {
            let s = s_idx as u8;
            let u = next.sim.units[s_idx];
            if st.is_controllable(s)
                || u.status != status::FIELD
                || u.mode == ai_mode::PLAYER
                || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
            {
                continue;
            }
            let (_, left) = ai_take_turn(st, &mut next.sim, sc, s);
            for &ls in left.as_slice() {
                unit_leaves(st, &mut next.sim, ls);
            }
            if !inp.npc_exits.is_empty() && next.sim.units[s as usize].status == status::FIELD {
                let nu = &next.sim.units[s as usize];
                if inp
                    .npc_exits
                    .iter()
                    .any(|ex| ex.slot == s && nu.x >= ex.x1 && nu.x <= ex.x2 && nu.y >= ex.y1 && nu.y <= ex.y2)
                {
                    next.won_turn = depth;
                    break;
                }
            }
            if check_combat_won(&next.sim, inp, ctx) {
                next.won_turn = depth;
                break;
            }
            if check_vip_dead(&next.sim, ctx) {
                next.vip_dead_turn = depth;
                break;
            }
        }
    }

    // Record raw player-phase boss damage BEFORE enemy terrain regen (+20% HP/turn on castle/fort) erases chip hits!
    if ctx.boss_slot != NONE && ctx.init_boss_hp > 0 {
        let post_bhp = if next.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            next.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };
        if pre_bhp > post_bhp {
            next.boss_hp_dealt_raw += ((pre_bhp - post_bhp) as f32) / (ctx.init_boss_hp as f32);
        }
    }

    // 3) Enemy turn start & phase
    if next.won_turn == 0 && next.vip_dead_turn == 0 {
        run_side_turn_start(st, &mut next.sim, false);
        let mut order = [0u8; 30];
        let n_ord = action_order(st, &mut next.sim, false, &mut order);
        for i in 0..n_ord {
            let s = order[i];
            if next.sim.units[s as usize].status != status::FIELD {
                continue;
            }
            let (_, left) = ai_take_turn(st, &mut next.sim, sc, s);
            for &ls in left.as_slice() {
                unit_leaves(st, &mut next.sim, ls);
                fire_defeat_ambushes(next, inp, ls);
            }
            if check_vip_dead(&next.sim, ctx) {
                next.vip_dead_turn = depth;
                break;
            }
            if check_combat_won(&next.sim, inp, ctx) {
                next.won_turn = depth;
                break;
            }
        }
    }

    // Measure post-enemy-phase VIP min HP & ally deaths BEFORE next-turn player regen!
    let mut new_deaths_this_turn = 0u8;
    for &s in &ctx.tracked_ours {
        let u = &next.sim.units[s as usize];
        if u.status != status::FIELD {
            let bit = 1u16 << s;
            if (next.dead_ally_mask & bit) == 0 {
                next.dead_ally_mask |= bit;
                new_deaths_this_turn += 1;
            }
            if ctx.is_vip(s) {
                next.vip_min_hp_ratio = 0.0;
                if next.vip_dead_turn == 0 {
                    next.vip_dead_turn = depth;
                }
            }
        } else if ctx.is_vip(s) {
            let o = next.sim.officer_of(s);
            let mh = max_hp(o).max(1) as f32;
            let r = (o.hp as f32) / mh;
            if r < next.vip_min_hp_ratio {
                next.vip_min_hp_ratio = r;
            }
        }
    }
    if depth == 1 {
        next.ally_deaths_t1 = new_deaths_this_turn;
    }

    // 3b) Scripted Survive-to-Turn Auto-Victory (trigger 9 -> BATTLE_END fires at start of next turn!)
    if next.won_turn == 0 && next.vip_dead_turn == 0 && inp.survive_victory_turn > 0 {
        let next_turn_1 = (inp.turn as usize) + 1 + (depth as usize);
        if next_turn_1 >= inp.survive_victory_turn as usize {
            next.won_turn = depth;
        }
    }

    // 4) Next-turn player regen & flag reset
    if next.won_turn == 0 && next.vip_dead_turn == 0 {
        run_side_turn_start(st, &mut next.sim, true);
    }

    if compute_metrics {
        recompute_rollout_metrics(next, inp, ctx);
    }
}

/// Recomputes summary metrics on a `RolloutState` (only needed at leaf evaluation or end of playout).
pub fn recompute_rollout_metrics(next: &mut RolloutState, inp: &PlannerInput, ctx: &BattleCtx) {
    let st = &inp.st;
    let mut end_enemies = 0usize;
    let mut end_enemy_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if next.sim.units[s].status == status::FIELD {
            end_enemies += 1;
            end_enemy_hp += next.sim.officer_of(s as u8).hp as i32;
        }
    }
    next.enemies_killed = (ctx.init_enemy_count as i32 - end_enemies as i32).max(0);
    let hp_removed = (ctx.init_enemy_hp - end_enemy_hp).max(0) as f32;
    let avg_foe_bar = if ctx.init_enemy_count > 0 {
        ((ctx.init_enemy_hp as f32) / (ctx.init_enemy_count as f32)).max(450.0)
    } else {
        600.0
    };
    next.enemy_hp_bars_removed = hp_removed / avg_foe_bar;

    if ctx.boss_slot != NONE && ctx.init_boss_hp > 0 {
        let cur_bhp = if next.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            next.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };
        next.boss_dmg_ratio = ((ctx.init_boss_hp - cur_bhp).max(0) as f32) / (ctx.init_boss_hp as f32);
    }

    let mut w_exp = 0.0f32;
    let mut f_exp = 0.0f32;
    let mut hp_sum = 0.0f32;
    let mut concave_sum = 0.0f32;
    let mut def_sum = 0.0f32;
    let mut alive_cnt = 0usize;
    let mut prog_sum = 0i32;
    let mut lv_sum = 0.0f32;
    let mut lv_cnt = 0.0f32;
    let mut max_lv = 1u8;
    let mut ranked_sub99: [(u8, u64); PLAYER_SLOTS] = [(NONE, 0); PLAYER_SLOTS];
    let mut ranked_len = 0usize;
    for &s in &ctx.tracked_ours {
        if next.sim.units[s as usize].status == status::FIELD {
            let oo = next.sim.officer_of(s);
            lv_sum += oo.level as f32;
            lv_cnt += 1.0;
            if oo.level > max_lv {
                max_lv = oo.level;
            }
        }
    }
    let avg_lv = if lv_cnt > 0.0 { lv_sum / lv_cnt } else { 1.0 };
    let early_snowball = avg_lv < 16.0;
    for &s in &ctx.tracked_ours {
        if next.sim.units[s as usize].status == status::FIELD {
            let oo = next.sim.officer_of(s);
            if !ctx.is_vip(s) && oo.level < 99 && !(oo.intel == 94 && oo.level >= 98) {
                let lv = oo.level as u64;
                let base_k = if early_snowball && oo.level < 24 {
                    let ew = ((inp.exp_weights[s as usize].max(0.0) * 100.0) as u64).min(1000);
                    let stat = (oo.force as u64) + (oo.lead as u64);
                    ew * 10_000 + lv * 200 + stat + (oo.exp as u64)
                } else {
                    let has_4mp = oo.level >= 24
                        && matches!(oo.cls, 1 | 2 | 4 | 5 | 6 | 7 | 8 | 12 | 15);
                    lv * lv * lv * 10 + lv * 100 + (oo.exp as u64) + if has_4mp { 18_000 } else { 0 }
                };
                let oid_tie = (0xffffu16.saturating_sub(next.sim.units[s as usize].officer)) as u64;
                ranked_sub99[ranked_len] = (s, (base_k << 16) | oid_tie);
                ranked_len += 1;
            }
        }
    }
    ranked_sub99[..ranked_len].sort_by(|a, b| b.1.cmp(&a.1));
    let funnel_active = early_snowball || (avg_lv >= 8.0 && max_lv >= 12);
    let win_team_bonus = if next.won_turn > 0 {
        if next.won_by_early_exit { inp.exit_bonus_exp } else { inp.combat_bonus_exp }
    } else {
        0
    } as f32;
    let exclude_vip_prog = ctx.tracked_ours.len() >= 2 && ctx.init_enemy_count > 0;
    for &s in &ctx.tracked_ours {
        let u = &next.sim.units[s as usize];
        let o = next.sim.officer_of(s);
        let cur_exp = (o.level as i32) * 100 + (o.exp as i32);
        let bonus_this = if win_team_bonus > 0.0 && u.status == status::FIELD && o.level < 99 {
            win_team_bonus
        } else {
            0.0
        };
        let diff = ((cur_exp - ctx.init_unit_exp[s as usize]).max(0) as f32) + bonus_this;
        let crossed_lv99 = o.level >= 99 && ctx.init_unit_exp[s as usize] < 9900;
        let lv_mult = if o.level >= 99 {
            0.03
        } else if o.level >= 85 {
            3.40
        } else if o.level >= 70 {
            2.60
        } else if ctx.is_vip(s) && o.level < 15 {
            if early_snowball { 1.80 } else { 3.20 }
        } else if ctx.is_vip(s) && o.level < 35 {
            2.55
        } else if ctx.is_vip(s) && o.level < 46 {
            2.15
        } else if o.level >= 55 {
            1.85
        } else if ctx.is_vip(s) && (o.level as f32) < avg_lv + 2.0 {
            1.65
        } else if o.level >= 45 {
            1.35
        } else {
            1.0
        };
        let funnel_mult = if o.level >= 99 {
            0.02
        } else if o.intel == 94 && o.level >= 98 {
            0.06
        } else {
            let mut m: f32 = lv_mult;
            let vip_needs_lv = ctx.is_vip(s) && o.level < 99;
            let is_band_or_sup = o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY;
            let is_key_support = is_band_or_sup || o.cls == CLASS_SORCERER;
            let sup_keep_deployed = is_key_support && (o.level < 24 || o.level < max_lv);
            // Track 1 — VIP (deployed in ~94% of battles): steady growth early while hyper-carry snowballs, then sprint to Lv.35+ -> Lv.99!
            if ctx.is_vip(s) {
                let vip_m = if early_snowball && max_lv < 10 && o.level < 15 {
                    2.60
                } else if o.level < 15 {
                    4.50
                } else if o.level < 35 {
                    3.80
                } else if o.level < 60 {
                    3.10
                } else {
                    2.50
                };
                if vip_m > m {
                    m = vip_m;
                }
            }
            // Band/Supply Lv.24 ignition (unlocks #30 Area Cheer / #33 Area Heal = infinite 0-item Lv.99 engine!)
            if is_band_or_sup {
                let sup_m = if o.level < 24 {
                    4.40
                } else if o.level < max_lv {
                    3.00
                } else {
                    1.90
                };
                if sup_m > m {
                    m = sup_m;
                }
            } else if o.cls == CLASS_SORCERER && o.level < max_lv {
                m = m.max(2.60);
            }
            // Track 2 — Laser-Sharp Hyper-Carry & Cubic-Locked Non-VIP Lv.99 Funnel:
            if funnel_active {
                if ranked_len > 0 && ranked_sub99[0].0 == s {
                    m = m.max(if o.level >= 40 {
                        6.80
                    } else if early_snowball && inp.exp_weights[s as usize] >= 3.0 {
                        5.80
                    } else if o.level >= 24 {
                        4.80
                    } else {
                        3.60
                    });
                } else if ranked_len > 1 && ranked_sub99[1].0 == s {
                    m = m.max(if early_snowball && inp.exp_weights[s as usize] >= 2.2 { 3.20 } else { 1.50 });
                } else if ranked_len > 2 && ranked_sub99[2].0 == s {
                    m = m.max(if early_snowball { 1.10 } else { 0.55 });
                } else if !vip_needs_lv && !sup_keep_deployed && !early_snowball {
                    m = m.min(0.05);
                }
            }
            m
        };
        w_exp += diff * inp.exp_weights[s as usize] * lv_mult;
        f_exp += diff * inp.exp_weights[s as usize] * funnel_mult;
        if crossed_lv99 {
            f_exp += 1_800.0;
        }
        let track_prog = !(exclude_vip_prog && ctx.is_vip(s));
        if u.status == status::FIELD {
            alive_cnt += 1;
            let mh = max_hp(o).max(1) as f32;
            let r = (o.hp as f32) / mh;
            hp_sum += r;
            concave_sum += r.max(0.0).sqrt();
            def_sum += terrain_defence(next.sim.terrain_at(st, u.x as usize, u.y as usize)) as f32;
            if track_prog {
                if let Some(ref pm) = ctx.progress_map {
                    let d = pm[u.y as usize * st.width + u.x as usize];
                    if d < 0xffff {
                        prog_sum += d as i32;
                    }
                }
            }
        } else if track_prog {
            // Dead ally keeps its initial distance so dying NEVER creates fake combat_progress!
            let d0 = ctx.init_unit_dist[s as usize];
            if d0 < 0xffff {
                prog_sum += d0 as i32;
            }
        }
    }
    next.weighted_exp_gained = w_exp;
    next.funnel_exp_gained = f_exp;
    next.end_avg_hp_ratio = if alive_cnt > 0 { hp_sum / (alive_cnt as f32) } else { 0.0 };
    next.concave_hp_sum = concave_sum;
    next.end_terrain_def_avg = if alive_cnt > 0 { def_sum / (alive_cnt as f32) } else { 0.0 };
    next.combat_progress = ctx.init_progress_sum - prog_sum;

    if let Some(ref emap) = ctx.escape_map {
        let mut best_d = 0xffffi32;
        for &os in &ctx.tracked_ours {
            if ctx.can_trigger_exit(inp, os) && next.sim.units[os as usize].status == status::FIELD {
                let ou = &next.sim.units[os as usize];
                let d = emap[ou.y as usize * st.width + ou.x as usize] as i32;
                if d < best_d {
                    best_d = d;
                }
            }
        }
        if best_d < 0xffff && ctx.init_escape_dist < 0xffff {
            next.escape_progress = ctx.init_escape_dist - best_d;
        }
    }
}

/// Advances `parent` by EXACTLY 1 full MAIN.EXE turn (player actions -> NPCs -> enemy phase -> next regen).
pub fn step_full_turn(
    parent: &RolloutState,
    actions: &[DirectAction],
    inp: &PlannerInput,
    ctx: &BattleCtx,
    sc: &mut AiScratch,
    seed: u32,
) -> RolloutState {
    let mut next = parent.clone();
    next.sim.rng = Rng::new(seed);
    next.depth = parent.depth.saturating_add(1);

    if next.won_turn > 0 || next.vip_dead_turn > 0 {
        return next;
    }

    let pre_bhp = if ctx.boss_slot != NONE && parent.sim.units[ctx.boss_slot as usize].status == status::FIELD {
        parent.sim.officer_of(ctx.boss_slot).hp as i32
    } else {
        0
    };

    for act in actions {
        if apply_player_action_and_events(&mut next, act, inp, ctx, sc) {
            break;
        }
    }

    finish_turn_after_player(&mut next, pre_bhp, inp, ctx, sc, true);
    next
}

/// Computes soft strategic shaping delta from an active LLM `StrategicDirective` inside Rust's
/// Coordinate Ascent leaf evaluator (`evaluate_rollout`). Always strictly subordinate to Tier 0A VIP survival.
fn directive_rollout_delta(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx, escape_committed: bool) -> f64 {
    if !inp.directive.active {
        return 0.0;
    }
    let dir = &inp.directive;
    let live_turn_1 = inp.turn.saturating_add(1).saturating_add(node.depth as u16);
    let dir_closeout = dir.is_closeout(live_turn_1);
    let mut delta = 0.0f64;

    // 1) Protected keep-alive slots (never accidentally kill sandbag or held boss while !dir_closeout!)
    if !dir_closeout && dir.keep_alive_mask != 0 {
        for es in PLAYER_SLOTS..UNIT_SLOTS {
            if !dir.is_keep_alive(es as u8) {
                continue;
            }
            // Auto-release actively charging boss unless on an exit-bonus map!
            if es as u8 == ctx.boss_slot && ctx.boss_actively_charging && dir.win_method != 1 {
                continue;
            }
            if inp.sim.units[es].status == status::FIELD && node.sim.units[es].status != status::FIELD {
                delta -= 52_000.0;
            }
        }
    }

    // 2) Focus target elimination & damage concentration
    if !escape_committed && dir.focus_mask != 0 {
        for es in PLAYER_SLOTS..UNIT_SLOTS {
            if !dir.is_focus(es as u8) || inp.sim.units[es].status != status::FIELD {
                continue;
            }
            if node.sim.units[es].status != status::FIELD {
                delta += 9_500.0;
            } else {
                let o0 = inp.sim.officer_of(es as u8);
                let o1 = node.sim.officer_of(es as u8);
                if o1.hp < o0.hp {
                    let mh = max_hp(o0).max(1) as f64;
                    delta += ((o0.hp - o1.hp) as f64 / mh) * 4_500.0;
                }
            }
        }
    }

    // 3) HERD_SANDBAG (phase=1) & FARM_CLOCK (phase=2) shaping
    if !dir_closeout && !escape_committed && dir.sandbag_slot != NONE && (dir.sandbag_slot as usize) < UNIT_SLOTS {
        let sb = dir.sandbag_slot as usize;
        if node.sim.units[sb].status == status::FIELD {
            let sbu1 = &node.sim.units[sb];
            let sbo1 = node.sim.officer_of(dir.sandbag_slot);
            if dir.phase == 1 {
                let ret_hp = ((max_hp(sbo1).max(1) as i32) / 5) * 2;
                if (sbo1.hp as i32) <= ret_hp && sbo1.hp > 0 {
                    delta += 7_500.0; // Successfully softened sandbag into retreat mode without killing!
                }
                if dir.sandbag_rec_x != NONE && dir.sandbag_rec_y != NONE {
                    let rx = dir.sandbag_rec_x as usize;
                    let ry = dir.sandbag_rec_y as usize;
                    let ally_blocks_rec = ctx.tracked_ours.iter().any(|&os| {
                        let ou = &node.sim.units[os as usize];
                        ou.status == status::FIELD && ou.x as usize == rx && ou.y as usize == ry
                    });
                    if ally_blocks_rec {
                        delta -= 6_500.0;
                    }
                    let sbu0 = &inp.sim.units[sb];
                    let d0 = manhattan(sbu0.x as usize, sbu0.y as usize, rx, ry) as i32;
                    let d1 = manhattan(sbu1.x as usize, sbu1.y as usize, rx, ry) as i32;
                    delta += ((d0 - d1).clamp(-4, 6) as f64) * 2_200.0;
                }
            } else if dir.phase == 2 && node.dead_ally_mask == 0 {
                delta += (node.funnel_exp_gained as f64) * 220.0 + (node.weighted_exp_gained as f64) * 85.0;
            }
        }
    }

    // 4) CLOSEOUT duel convergence (exact actor -> target closing!)
    if dir_closeout
        && dir.win_method == 2
        && dir.duel_actor_slot != NONE
        && dir.duel_target_slot != NONE
        && (dir.duel_actor_slot as usize) < PLAYER_SLOTS
        && (dir.duel_target_slot as usize) < UNIT_SLOTS
    {
        if node.duel_triggered {
            delta += 36_000.0;
        } else {
            let aslot = dir.duel_actor_slot as usize;
            let tslot = dir.duel_target_slot as usize;
            if inp.sim.units[aslot].status == status::FIELD
                && node.sim.units[aslot].status == status::FIELD
                && node.sim.units[tslot].status == status::FIELD
            {
                let delta_steps = if ctx.dir_duel_target_xy
                    == Some((node.sim.units[tslot].x, node.sim.units[tslot].y))
                {
                    ctx.dir_duel_map.as_deref().and_then(|dm| {
                        let w = inp.st.width;
                        let g0 = dm[inp.sim.units[aslot].y as usize * w + inp.sim.units[aslot].x as usize];
                        let g1 = dm[node.sim.units[aslot].y as usize * w + node.sim.units[aslot].x as usize];
                        if g0 < 0xffff && g1 < 0xffff {
                            Some((g0 as i32) - (g1 as i32))
                        } else {
                            None
                        }
                    })
                } else {
                    None
                };
                let gain = delta_steps.unwrap_or_else(|| {
                    let d0 = manhattan(
                        inp.sim.units[aslot].x as usize,
                        inp.sim.units[aslot].y as usize,
                        inp.sim.units[tslot].x as usize,
                        inp.sim.units[tslot].y as usize,
                    ) as i32;
                    let d1 = manhattan(
                        node.sim.units[aslot].x as usize,
                        node.sim.units[aslot].y as usize,
                        node.sim.units[tslot].x as usize,
                        node.sim.units[tslot].y as usize,
                    ) as i32;
                    d0 - d1
                });
                delta += (gain.clamp(-4, 12) as f64) * 3_200.0;
            }
        }
    }

    // 5) Consumables conservation, treasure collection, ambush avoidance
    if dir.save_consumables() && !dir_closeout {
        delta -= (node.items_used as f64) * 1_600.0;
    }
    if dir.collect_treasures() && node.treasure_collected {
        delta += 5_500.0;
    }
    if !dir.allow_ambush() && !dir_closeout && node.ambush_popped {
        delta -= 18_000.0;
    }
    delta
}

/// Clean Lexicographic Evaluator — strictly separates Tier 0 (VIP/Win) >> Tier 1 (Survival/Kills/Tempo)
/// >> Tier 2 (HP/Terrain/Events) >> Tier 3 (EXP). Zero reward-hacking!
pub fn evaluate_rollout(
    node: &RolloutState,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    escape_committed: bool,
    safe_farm_mode: bool,
    boss_rush: bool,
) -> f64 {
    let dead_allies = node.dead_ally_mask.count_ones() as f64;
    let hold_boss_cleanup = ctx.hold_boss_cleanup;
    let urgent_finish = boss_rush
        || hold_boss_cleanup
        || ctx.rem_turns <= ctx.finish_buffer + 6
        || escape_committed
        || (ctx.boss_actively_charging && (ctx.total_team_hp_items >= 4 || ctx.init_enemy_count <= 8))
        || (ctx.pace_tight && ctx.avg_squad_hp_ratio >= 0.72 && ctx.init_enemy_count <= 8);

    // Tier 0A: VIP Death -> Absolute Rejection
    if node.vip_dead_turn > 0 {
        return -10_000_000.0 + (node.vip_dead_turn as f64) * 100_000.0 - dead_allies * 10_000.0;
    }

    // Tier 0B: Victory
    if node.won_turn > 0 {
        let cur_foes = get_alive_enemies(&node.sim).len();
        let boss_near_exit = ctx.boss_slot != NONE
            && inp.sim.units[ctx.boss_slot as usize].status == status::FIELD
            && inp.escape_coords.iter().any(|&(ex, ey)| {
                manhattan(
                    inp.sim.units[ctx.boss_slot as usize].x as usize,
                    inp.sim.units[ctx.boss_slot as usize].y as usize,
                    ex as usize,
                    ey as usize,
                ) <= 2
            });
        let suppress_early_exit = node.won_by_early_exit
            && !escape_committed
            && inp.preferred_victory != 1
            && ctx.rem_turns > ctx.finish_buffer + 5
            && cur_foes > 3
            && !boss_near_exit;
        let suppress_farm_win = safe_farm_mode
            && ctx.safe_farm_allowed
            && !escape_committed
            && !node.won_by_early_exit;
        let live_turn_1 = inp.turn.saturating_add(1).saturating_add(node.depth as u16);
        let live_rem = (ctx.rem_turns - (node.depth as i32)).max(1);
        let dir_closeout = inp.directive.is_closeout(live_turn_1);
        let alive_ours = ctx
            .tracked_ours
            .iter()
            .filter(|&&os| node.sim.units[os as usize].status == status::FIELD)
            .count();
        let killable_foes = (PLAYER_SLOTS..UNIT_SLOTS)
            .filter(|&es| {
                if node.sim.units[es].status != status::FIELD {
                    return false;
                }
                let es_u8 = es as u8;
                let prot_boss = !inp.rout_victory_only
                    && es_u8 == ctx.boss_slot
                    && (inp.exit_bonus_exp > inp.combat_bonus_exp || inp.directive.win_method == 1);
                !prot_boss && !inp.directive.is_keep_alive(es_u8)
            })
            .count();
        let dir_early_exit_defer = node.won_by_early_exit
            && alive_ours >= 3
            && killable_foes >= 2
            && live_rem > (ctx.escape_turns_needed + 4).max(6);
        let suppress_dir_early_end = inp.directive.forbid_early_end()
            && !dir_closeout
            && !escape_committed
            && alive_ours > 2
            && dead_allies == 0.0
            && !(ctx.boss_actively_charging && !node.won_by_early_exit && inp.directive.win_method != 1)
            && live_rem > 4
            && (dir_early_exit_defer
                || (inp.directive.win_method == 1 && !node.won_by_early_exit)
                || matches!(inp.directive.phase, 1 | 2));
        if suppress_early_exit || suppress_dir_early_end {
            return -68_000.0;
        }
        if suppress_farm_win {
            return -45_000.0;
        }
        let dir_win_bonus = if inp.directive.active && dir_closeout {
            if inp.directive.win_method == 1 && node.won_by_early_exit {
                35_000.0
            } else if inp.directive.win_method == 2 && node.duel_triggered {
                42_000.0
            } else {
                0.0
            }
        } else {
            0.0
        };
        return 1_000_000.0
            + dir_win_bonus
            - dead_allies * (if urgent_finish { 11_000.0 } else { 46_000.0 })
            - (node.won_turn as f64) * (if ctx.rem_turns <= 4 { 20_000.0 } else { 3_500.0 })
            + (if node.defect_triggered { 28_000.0 } else { 0.0 })
            + (node.weighted_exp_gained as f64) * 45.0
            + (node.enemies_killed as f64) * 2_000.0;
    }

    let mut sc = 0.0f64;

    // Tier 1A: Resource-Aware Ally Preservation + VIP Crit-Cliff & Post-Leaf Trap/Isolation Protection
    let ally_death_pen = if escape_committed {
        6_000.0
    } else if safe_farm_mode {
        62_000.0
    } else if boss_rush || hold_boss_cleanup || ctx.rem_turns <= ctx.finish_buffer + 4 {
        16_000.0
    } else if urgent_finish {
        24_000.0
    } else {
        62_000.0
    };
    sc -= dead_allies * ally_death_pen;
    sc -= (node.ally_deaths_t1 as f64) * (if escape_committed { 2_000.0 } else if hold_boss_cleanup { 5_000.0 } else { 15_000.0 });
    sc += (node.vip_min_hp_ratio as f64) * (if escape_committed {
        if ctx.total_team_hp_items == 0 { 28_000.0 } else { 22_000.0 }
    } else {
        8_500.0
    });
    if !escape_committed && !boss_rush && node.vip_min_hp_ratio < 0.48 {
        sc -= ((0.48 - node.vip_min_hp_ratio) as f64) * 60_000.0;
    }

    // Post-leaf next-turn VIP trap, frontline-exposure & escort-isolation guard!
    if ctx.leader_slot != NONE && node.sim.units[ctx.leader_slot as usize].status == status::FIELD {
        let lu = &node.sim.units[ctx.leader_slot as usize];
        let lo = node.sim.officer_of(ctx.leader_slot);
        let lhp_r = (lo.hp as f32) / (max_hp(lo).max(1) as f32);
        let mut threats_next = 0i32;
        for es in PLAYER_SLOTS..UNIT_SLOTS {
            let eu = &node.sim.units[es];
            if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
                continue;
            }
            let eo = node.sim.officer_of(es as u8);
            let reach = (if eu.mode == ai_mode::HOLD { 0 } else { move_points(eo, &inp.st.items) as usize })
                + if CLASS_RANGE[eo.cls as usize] >= 2 { 2 } else { 1 };
            let d = manhattan(lu.x as usize, lu.y as usize, eu.x as usize, eu.y as usize);
            if d <= reach {
                threats_next += 1;
            }
        }
        let mut min_guard_d = 99usize;
        let mut front_min_d = 0xffffu16;
        let mut alive_guards = 0usize;
        for &os in &ctx.tracked_ours {
            if ctx.is_vip(os) {
                continue;
            }
            let ou = &node.sim.units[os as usize];
            if ou.status != status::FIELD {
                continue;
            }
            alive_guards += 1;
            let gd = manhattan(lu.x as usize, lu.y as usize, ou.x as usize, ou.y as usize);
            if gd < min_guard_d {
                min_guard_d = gd;
            }
            if let Some(ref pm) = ctx.progress_map {
                let d = pm[ou.y as usize * inp.st.width + ou.x as usize];
                if d < front_min_d {
                    front_min_d = d;
                }
            }
        }
        if !escape_committed {
            if threats_next >= 2 && (alive_guards >= 2 || lhp_r < 0.85) {
                sc -= ((threats_next - 1) as f64) * (if lhp_r < 0.55 { 24_000.0 } else if lhp_r < 0.85 { 11_000.0 } else { 4_800.0 });
            } else if threats_next >= 1 && lhp_r < 0.48 {
                sc -= 18_000.0;
            }
            if alive_guards >= 2 && min_guard_d > 5 {
                sc -= ((min_guard_d - 5) as f64) * 2_000.0;
            }
            if alive_guards >= 2 && threats_next >= 1 {
                if let Some(ref pm) = ctx.progress_map {
                    let vip_d = pm[lu.y as usize * inp.st.width + lu.x as usize];
                    if front_min_d < 0xffff && vip_d < front_min_d {
                        sc -= 4_200.0;
                    }
                }
            }
        } else if threats_next >= 2 {
            let esc_clock_tight = ctx.total_team_hp_items == 0 && ctx.rem_turns <= ctx.escape_turns_needed + 4;
            let per_threat = if esc_clock_tight {
                if lhp_r < 0.55 { 14_000.0 } else { 0.0 }
            } else if ctx.total_team_hp_items == 0 {
                if lhp_r < 0.52 { 22_000.0 } else if lhp_r < 0.72 { 10_000.0 } else { 2_500.0 }
            } else if lhp_r < 0.65 {
                11_000.0
            } else {
                2_500.0
            };
            sc -= ((threats_next - 1) as f64) * per_threat;
        } else if ctx.total_team_hp_items == 0 && threats_next >= 1 && lhp_r < 0.48 && ctx.rem_turns > ctx.escape_turns_needed + 3 {
            sc -= 14_000.0;
        }
    }

    // Tier 1B: Objective & Combat Tempo
    if escape_committed {
        // Breakout priority balanced against 0-item VIP survival!
        let esc_step_w = if ctx.total_team_hp_items == 0 { 25_000.0 } else { 26_000.0 };
        sc += (node.escape_progress as f64) * esc_step_w;
        if node.escape_progress > 0 {
            sc += if ctx.total_team_hp_items == 0 { 22_000.0 } else { 24_000.0 };
        } else {
            sc -= 12_000.0;
        }
        sc += (node.enemies_killed as f64) * 4_500.0;
        sc += (node.enemy_hp_bars_removed as f64) * 1_800.0;
        sc += (node.concave_hp_sum as f64) * 2_400.0;
        if node.switch_activated {
            sc += 28_000.0;
        }
        if node.ambush_popped {
            sc -= 3_500.0;
        }
        sc -= (node.items_used as f64) * 500.0;
        return sc + directive_rollout_delta(node, inp, ctx, true);
    }

    if safe_farm_mode {
        // Inside HARD-GATED SAFE_FARM: protect sandbag & boss, reward Band-cross MP cluster + pure weighted EXP & zero deaths!
        let sb_dead = ctx.sandbag_slot != NONE
            && node.sim.units[ctx.sandbag_slot as usize].status != status::FIELD;
        let boss_dead = !inp.rout_victory_only
            && ctx.boss_slot != NONE
            && node.sim.units[ctx.boss_slot as usize].status != status::FIELD;
        if sb_dead || boss_dead {
            sc -= 55_000.0;
        }
        if ctx.has_band_unit {
            let mut band_pairs = 0i32;
            for &os in &ctx.tracked_ours {
                let ou = &node.sim.units[os as usize];
                if ou.status != status::FIELD {
                    continue;
                }
                let oo = node.sim.officer_of(os);
                if oo.level >= 99 || inp.exp_weights[os as usize] <= 0.0 || max_mp(oo) < 8 {
                    continue;
                }
                for &bs in &ctx.tracked_ours {
                    if bs == os {
                        continue;
                    }
                    let bu = &node.sim.units[bs as usize];
                    if bu.status == status::FIELD
                        && node.sim.officer_of(bs).cls == CLASS_BAND
                        && manhattan(ou.x as usize, ou.y as usize, bu.x as usize, bu.y as usize) == 1
                    {
                        band_pairs += 1;
                        break;
                    }
                }
            }
            sc += (band_pairs.min(8) as f64) * 950.0;
        }
        sc += (node.concave_hp_sum as f64) * (ctx.hp_shadow_price as f64);
        sc += (node.enemies_killed as f64) * (if ctx.init_enemy_count <= 1 { 0.0 } else { 16_000.0 });
        sc += (node.funnel_exp_gained as f64) * 480.0 + (node.weighted_exp_gained as f64) * 160.0;
        sc -= (node.items_used as f64) * (if ctx.total_team_hp_items <= 6 { 1_800.0 } else { 500.0 });
        sc -= (node.tactic_books_used as f64) * 15.0;
        sc += (node.end_terrain_def_avg as f64) * 30.0;
        return sc + directive_rollout_delta(node, inp, ctx, false);
    }

    // PURE COMBAT / BOSS_RUSH MODE: Zero sandbag/farm distortion!
    let passive_garrison = ctx.nearby_charging_enemies == 0 && ctx.avg_squad_hp_ratio >= 0.78;
    sc += (node.enemies_killed as f64) * 20_000.0;
    sc += (node.enemy_hp_bars_removed as f64) * (if hold_boss_cleanup && ctx.boss_on_rec { 12_500.0 } else { 7_500.0 });
    sc += (node.boss_dmg_ratio as f64)
        * (if boss_rush || ctx.rem_turns <= ctx.finish_buffer + 4 {
            75_000.0
        } else if hold_boss_cleanup {
            55_000.0
        } else if ctx.boss_actively_charging || (passive_garrison && ctx.pace_ratio >= 0.52) {
            24_000.0
        } else {
            10_500.0
        });
    if hold_boss_cleanup && ctx.boss_on_rec && ctx.boss_slot != NONE && node.sim.units[ctx.boss_slot as usize].status == status::FIELD {
        sc += (node.boss_hp_dealt_raw as f64) * 18_000.0;
        let bu = &node.sim.units[ctx.boss_slot as usize];
        let mut ready_attackers = 0i32;
        for &os in &ctx.tracked_ours {
            if ctx.is_vip(os) {
                continue;
            }
            let ou = &node.sim.units[os as usize];
            if ou.status != status::FIELD {
                continue;
            }
            let oo = node.sim.officer_of(os);
            if oo.cls == CLASS_BAND || oo.cls == CLASS_SUPPLY {
                continue;
            }
            let d = manhattan(ou.x as usize, ou.y as usize, bu.x as usize, bu.y as usize);
            let strike_r = if CLASS_RANGE[oo.cls as usize] >= 2 || oo.cls == CLASS_SORCERER { 2 } else { 1 };
            if d <= strike_r + 1 && (oo.hp as f32) >= (max_hp(oo).max(1) as f32) * 0.45 {
                ready_attackers += 1;
            }
        }
        sc += (ready_attackers.min(4) as f64) * 3_200.0;
    }
    if hold_boss_cleanup && ctx.has_band_unit {
        let mut band_mp_pairs = 0i32;
        for &os in &ctx.tracked_ours {
            let ou = &node.sim.units[os as usize];
            if ou.status != status::FIELD {
                continue;
            }
            let oo = node.sim.officer_of(os);
            if oo.cls == CLASS_BAND || oo.cls == CLASS_SUPPLY {
                continue;
            }
            if max_mp(oo) >= 12 && ou.mp < 16 {
                for &bs in &ctx.tracked_ours {
                    let bu = &node.sim.units[bs as usize];
                    if bu.status == status::FIELD
                        && node.sim.officer_of(bs).cls == CLASS_BAND
                        && manhattan(ou.x as usize, ou.y as usize, bu.x as usize, bu.y as usize) == 1
                    {
                        band_mp_pairs += 1;
                        break;
                    }
                }
            }
        }
        sc += (band_mp_pairs.min(3) as f64) * 950.0;
    }

    // Tier 2: Concave HP, Events, Terrain, Anti-Stall
    let breach_push = boss_rush
        || hold_boss_cleanup
        || (ctx.pace_tight && ctx.avg_squad_hp_ratio >= 0.72)
        || (passive_garrison && ctx.pace_ratio >= 0.56)
        || ctx.rem_turns <= ctx.finish_buffer + 5;
    let hp_price = if hold_boss_cleanup {
        (ctx.hp_shadow_price as f64) * 0.45
    } else if breach_push {
        (ctx.hp_shadow_price as f64) * 0.58
    } else {
        ctx.hp_shadow_price as f64
    };
    sc += (node.concave_hp_sum as f64) * hp_price;
    if node.defect_triggered {
        sc += 28_000.0;
    }
    if node.duel_triggered {
        sc += 12_000.0;
    }
    if node.switch_activated {
        sc += 28_000.0;
    }
    if node.treasure_collected {
        sc += 3_500.0;
    }
    if node.ambush_popped {
        sc -= if ctx.nearby_charging_enemies >= 1 { 20_000.0 } else { 5_000.0 };
    }

    // Non-healing stall killer: strictly forbids standing still outside passive garrisons!
    let zero_dmg = node.enemies_killed == 0 && node.enemy_hp_bars_removed < 0.12 && node.boss_hp_dealt_raw < 0.08;
    let passive_stall = zero_dmg
        && node.combat_progress <= 0
        && node.end_avg_hp_ratio <= ctx.avg_squad_hp_ratio + 0.02
        && !node.switch_activated
        && !node.duel_triggered;
    if passive_stall {
        sc -= if hold_boss_cleanup { 38_000.0 } else if breach_push { 16_000.0 } else if ctx.pace_tight { 9_000.0 } else { 4_800.0 };
    } else if hold_boss_cleanup && zero_dmg && node.boss_dmg_ratio < 0.04 && !node.switch_activated {
        // Even if shuffling 1 tile forward, dealing ZERO damage to a stationary HOLD boss garrison guarantees timeout!
        sc -= 18_000.0;
    }

    let prog_w = if boss_rush || ctx.rem_turns <= ctx.finish_buffer + 5 {
        620.0
    } else if breach_push {
        480.0
    } else if ctx.pace_tight || passive_garrison {
        340.0
    } else {
        160.0
    };
    let zero_items = ctx.total_team_hp_items == 0;
    sc += (node.combat_progress as f64) * prog_w;
    sc += (node.end_terrain_def_avg as f64) * (if urgent_finish { 18.0 } else if zero_items { 88.0 } else { 48.0 });
    if zero_items && !hold_boss_cleanup && !boss_rush && !ctx.pace_tight {
        let mut rec_shuttle_val = 0.0f64;
        for &os in &ctx.tracked_ours {
            let ou = &node.sim.units[os as usize];
            if ou.status != status::FIELD {
                continue;
            }
            let oo = node.sim.officer_of(os);
            let hp_r = (oo.hp as f32) / (max_hp(oo).max(1) as f32);
            let on_rec = crate::engine::ai::on_recovery_terrain_sim(&inp.st, &node.sim, ou.x as usize, ou.y as usize);
            let tdef = terrain_defence(node.sim.terrain_at(&inp.st, ou.x as usize, ou.y as usize));
            if on_rec && hp_r < 0.85 {
                rec_shuttle_val += if ctx.is_vip(os) { 820.0 } else { 480.0 };
            } else if on_rec || tdef >= 20 {
                rec_shuttle_val += 180.0;
            }
        }
        sc += rec_shuttle_val;
    }
    sc -= (node.items_used as f64) * (if ctx.total_team_hp_items <= 6 { 1_500.0 } else if ctx.total_team_hp_items <= 12 { 500.0 } else { 220.0 });
    sc -= (node.tactic_books_used as f64) * 18.0;

    // Tier 3: Clean EXP Tiebreaker (STRICTLY 0 when dealing zero net damage near enemies or stalling!)
    let exp_w = if zero_dmg && (node.combat_progress <= 0 || ctx.nearby_enemies > 0) {
        0.0
    } else if (ctx.pace_tight || breach_push) && zero_dmg {
        0.0
    } else {
        26.0
    };
    sc += (node.weighted_exp_gained as f64) * exp_w;

    sc + directive_rollout_delta(node, inp, ctx, false)
}
