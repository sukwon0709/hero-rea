//! Bit-exact port of `web/src/engine/battle/ai.ts` + `web/src/direct.ts` (`executeDirectUnit`).

use super::combat::*;
use super::hex::*;
use super::rules::*;
use super::types::*;

#[derive(Clone, Debug)]
pub struct AiScratch {
    pub grid: Vec<u8>,
    pub foe_map: Vec<u8>,
    pub influence: Vec<u8>,
    pub castable: [u8; TACTIC_COUNT],
    pub castable_len: usize,
    pub target: u8,
    pub dest: Option<(usize, usize)>,
    pub tactic: u8,
    pub tactic_pick: u8,
    pub phys_pick: u8,
    pub tactic_target: u8,
    pub score: u8,
}

impl AiScratch {
    pub fn new(cells: usize) -> Self {
        Self {
            grid: vec![NONE; cells],
            foe_map: vec![NONE; cells],
            influence: vec![0; cells],
            castable: [0; TACTIC_COUNT],
            castable_len: 0,
            target: NONE,
            dest: None,
            tactic: NONE,
            tactic_pick: NONE,
            phys_pick: NONE,
            tactic_target: NONE,
            score: 0,
        }
    }
}

#[inline]
pub fn on_recovery_terrain(st: &StaticData, x: usize, y: usize) -> bool {
    let t = st.terrain_at(x, y);
    t == TERRAIN_VILLAGE || t == TERRAIN_FORTRESS || t == TERRAIN_BARRACKS
}

#[inline]
pub fn on_recovery_terrain_sim(st: &StaticData, sim: &SimState, x: usize, y: usize) -> bool {
    let t = sim.terrain_at(st, x, y);
    t == TERRAIN_VILLAGE || t == TERRAIN_FORTRESS || t == TERRAIN_BARRACKS
}

#[inline]
pub fn is_weak(sim: &SimState, u: &Unit) -> bool {
    let oid = u.officer as usize;
    if oid >= sim.officers.len() {
        return false;
    }
    let o = &sim.officers[oid];
    ((max_hp(o) as i32) / 5) * 2 >= (o.hp as i32) || u.morale < 40
}

pub fn ai_prepare(st: &StaticData, sim: &SimState, sc: &mut AiScratch, slot: u8) {
    let u = &sim.units[slot as usize];
    let rt = CLASS_RANGE[sim.officer_of(slot).cls as usize];
    let n = st.width * st.height;
    sc.foe_map[..n].fill(NONE);
    let mut tmp = [NONE; 28];
    for i in 0..UNIT_SLOTS {
        let e = &sim.units[i];
        if side_of(e.slot) == side_of(u.slot) || e.status != status::FIELD {
            continue;
        }
        units_in_range_into(
            st,
            sim,
            e.slot,
            rt,
            e.x as usize,
            e.y as usize,
            false,
            Some(&mut sc.foe_map[..n]),
            &mut tmp,
        );
    }
    sc.influence[..n].fill(0);
    if is_weak(sim, u) {
        for y in 0..st.height {
            let row = y * st.width;
            for x in 0..st.width {
                if on_recovery_terrain_sim(st, sim, x, y) {
                    sc.influence[row + x] = sc.influence[row + x].wrapping_add(50);
                }
            }
        }
    }
    sc.score = 0;
    sc.target = NONE;
    sc.dest = None;
    sc.tactic = NONE;
}

pub fn spread_influence(st: &StaticData, sim: &SimState, sc: &mut AiScratch, v: i32, x: usize, y: usize) {
    if v <= 0 {
        return;
    }
    let i = y * st.width + x;
    if terrain_defence(sim.terrain_idx(st, i)) != 0xff && sc.influence[i] == 0 && sim.unit_at[i] == NONE {
        sc.influence[i] = sc.influence[i].wrapping_add(v as u8);
    }
    for dir in 0..4usize {
        if let Some((nx, ny)) = neighbour(st, x, y, dir) {
            spread_influence(st, sim, sc, v - 20, nx, ny);
        }
    }
}

pub fn attack_score(st: &StaticData, sim: &SimState, slot: u8, t: u8) -> u16 {
    if t == NONE {
        return 0;
    }
    let u = &sim.units[slot as usize];
    let tu = &sim.units[t as usize];
    if side_of(tu.slot) == side_of(u.slot) {
        return 0;
    }
    let ou = sim.officer_of(slot);
    let ot = sim.officer_of(t);
    let atk = attack_power(ou, u.morale, &st.items);
    let mut def = defence_power(ot, tu.morale, &st.items);
    let ga = class_group(ou.cls);
    let gt = class_group(ot.cls);
    if (ga == 0 && gt == 1) || (ga == 1 && gt == 2) || (ga == 2 && gt == 0) {
        def = u16_wrap(def - (def >> 2));
    }
    if (gt == 0 && ga == 1) || (gt == 1 && ga == 2) || (gt == 2 && ga == 0) {
        def = u16_wrap(def + (def >> 2));
    }
    let mut dmg = 1i32;
    if (def >> 1) < atk {
        dmg = ((atk - (def >> 1))
            * (100 - terrain_defence(sim.terrain_at(st, tu.x as usize, tu.y as usize)) as i32))
            / 100;
    }
    let mut bonus = (ou.hp as i32) / 6;
    if u.target == t {
        bonus += 30;
    }
    u16_wrap(bonus + dmg) as u16
}

fn best_attack(st: &StaticData, sim: &SimState, sc: &mut AiScratch, slot: u8, x: usize, y: usize) -> u8 {
    let rt = CLASS_RANGE[sim.officer_of(slot).cls as usize];
    let mut best = 0u8;
    sc.phys_pick = NONE;
    let mut list = [NONE; 28];
    let n = units_in_range_into(st, sim, slot, rt, x, y, false, None, &mut list);
    for i in 0..n {
        let t = list[i];
        let mut v = ((attack_score(st, sim, slot, t) >> 4) & 0xff) as u8;
        if v == 0 {
            v = 1;
        }
        if v > best {
            best = v;
            sc.phys_pick = t;
        }
    }
    best
}

fn heal_score(sim: &mut SimState, target_slot: u8, caster_slot: u8, p: u8) -> u16 {
    let target = sim.units[target_slot as usize];
    if target.status != status::FIELD {
        return 0;
    }
    let ot = *sim.officer_of(target_slot);
    let oc = *sim.officer_of(caster_slot);
    let pw = (p >> 4) as i32;
    let mut hp = 0i32;
    let mut m = 0i32;
    if (p & 1) != 0 {
        hp = (pw + 1) * 600 + u16_wrap(oc.intel as i32 * oc.level as i32) / 20;
        hp += sim.rng.rand(u16_wrap(hp) / 10);
        let mh = max_hp(&ot) as i32;
        hp = hp.min(mh - ot.hp as i32);
        if mh / 10 > hp {
            hp = 0;
        }
        if hp != 0 {
            hp += (2 - pw) * 50;
        }
    }
    if (p & 2) != 0 {
        m = (pw + 3) * 10 + (oc.level as i32) / 10;
        m += sim.rng.rand(u16_wrap(m) / 10);
        m = m.min(100 - target.morale as i32);
        if m < 10 {
            m = 0;
        }
        if m != 0 {
            m += (2 - pw) * 5;
        }
        if target.morale < 40 {
            m *= 20;
        }
    }
    u16_wrap(m + hp) as u16
}

fn tactic_score(st: &StaticData, sim: &mut SimState, slot: u8, t: u8, ts: u8) -> u16 {
    let oc = *sim.officer_of(slot);
    let tu = sim.units[ts as usize];
    let ot = *sim.officer_of(ts);
    let terr = sim.terrain_at(st, tu.x as usize, tu.y as usize);
    let p = TACTIC_POWER[t as usize] as i32;
    let rain = WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN;
    if t <= 14 {
        let e = (t / 5) as i32;
        if e == 0 && rain {
            return 0;
        }
        if !tactic_terrain_ok(e as u8, terr) {
            return 0;
        }
        let pc = oc.intel as i32 + u16_wrap(oc.level as i32 * oc.intel as i32) / 50;
        let pt = u16_wrap(ot.level as i32 * ot.intel as i32) / 50;
        let mut v = u16_wrap(u16_wrap(((p + 1) * 4 + e) * 50 + pc) * 2 - pt - ot.intel as i32);
        if (e == 0 && terr == TERRAIN_FOREST) || (e == 1 && rain) {
            v = u16_wrap(v + (v >> 2));
        }
        return u16_wrap(v + sim.rng.rand(v / 50)) as u16;
    }
    if t <= 17 {
        if (tu.flags & unit_flag::CONFUSED) != 0 {
            return 0;
        }
        let v = if tactic_succeeds(&mut sim.rng, &oc, &ot, 0x82) {
            300
        } else {
            0
        };
        return u16_wrap(v + sim.rng.rand(300)) as u16;
    }
    if t <= 20 {
        let mut v = u16_wrap((oc.level as i32) / 10 + (p + 2) * 10 - (ot.level as i32) / 10);
        v = v.min(tu.morale as i32);
        return u16_wrap((sim.rng.rand(10) + 1) * v) as u16;
    }
    if t <= 29 {
        let kind = if t >= 27 { 3 } else if t >= 24 { 1 } else { 2 };
        let full = max_hp(&ot) == ot.hp;
        if kind == 1 && full {
            return 0;
        }
        if kind == 2 && tu.morale == 100 {
            return 0;
        }
        if kind == 3 && full && tu.morale == 100 {
            return 0;
        }
        return heal_score(sim, ts, slot, ((p as u8) << 4) | kind);
    }
    0
}

fn best_tactic(st: &StaticData, sim: &mut SimState, sc: &mut AiScratch, slot: u8, x: usize, y: usize) -> u8 {
    let mut best = 0u16;
    sc.tactic_target = NONE;
    sc.tactic_pick = NONE;
    let u_target = sim.units[slot as usize].target;
    let mut list = [NONE; 28];
    for ci in 0..sc.castable_len {
        let t = sc.castable[ci];
        let p = TACTIC_POWER[t as usize];
        if p == 3 {
            let kind = if t > 0x20 { 1 } else { 2 };
            let sub = (t - 30) % 3;
            let n = units_in_range_into(st, sim, slot, sub | 0x80, x, y, true, None, &mut list);
            let mut sum = 0i32;
            for i in 0..n {
                sum = u16_wrap(sum + heal_score(sim, list[i], slot, (sub << 4) | kind) as i32);
            }
            let v = (((sum - 100).max(0) >> 4).min(255)) as u16;
            if v > best {
                best = v;
                sc.tactic_target = NONE;
                sc.tactic_pick = t;
            }
        } else {
            let n = units_in_range_into(st, sim, slot, p | 0x80, x, y, t >= 0x15, None, &mut list);
            for i in 0..n {
                let ts = list[i];
                let mut v = ((tactic_score(st, sim, slot, t, ts) >> 4).min(255)) as u16;
                if v != 0 && ts == u_target {
                    v += 30;
                }
                if v > best {
                    best = v;
                    sc.tactic_target = ts;
                    sc.tactic_pick = t;
                }
            }
        }
    }
    best as u8
}

fn evaluate_cell(st: &StaticData, sim: &mut SimState, sc: &mut AiScratch, slot: u8, x: usize, y: usize) {
    let i = y * st.width + x;
    let u = sim.units[slot as usize];
    let own = x == u.x as usize && y == u.y as usize;
    if sim.unit_at[i] != NONE && !own {
        return;
    }
    let mut phys = 0u8;
    let mut tac = 0u8;
    if (u.flags & unit_flag::SCRIPTED) == 0 {
        if u.mode != ai_mode::MOVE_NO_ATTACK {
            if sc.foe_map[i] != NONE || own {
                phys = best_attack(st, sim, sc, slot, x, y);
            }
            tac = best_tactic(st, sim, sc, slot, x, y);
            sc.influence[i] = sc.influence[i].wrapping_add(phys.max(tac));
        }
        let def_bonus = (terrain_defence(sim.terrain_idx(st, i)) / 5).min(255 - sc.influence[i]);
        sc.influence[i] += def_bonus;
        if own && sc.influence[i] < 255 {
            sc.influence[i] += 1;
        }
    }
    if sc.influence[i] > sc.score {
        if tac > phys {
            sc.tactic = sc.tactic_pick;
            sc.target = sc.tactic_target;
        } else {
            sc.tactic = NONE;
            sc.target = sc.phys_pick;
        }
        sc.score = sc.influence[i];
        sc.dest = Some((x, y));
    }
}

fn evaluate_reachable(st: &StaticData, sim: &mut SimState, sc: &mut AiScratch, slot: u8, max_cost: u8) {
    let sx = sim.units[slot as usize].x as usize;
    let sy = sim.units[slot as usize].y as usize;
    // Clone grid out temporarily to satisfy borrow checker cleanly with zero extra heap allocs via swap
    let mut grid = core::mem::take(&mut sc.grid);
    let mut on_start = || {
        sc.score = 0;
        sc.target = NONE;
        sc.dest = None;
        sc.tactic = NONE;
        sc.castable_len = castable_tactics_into(
            sim.officer_of(slot),
            sim.units[slot as usize].mp,
            &st.learn,
            &mut sc.castable,
        );
    };
    // Because flood_move reads `sim` (immutable) and `evaluate_cell` mutates `sim.rng`,
    // we collect visited cells or run the exact flood loop directly here so `sim.rng` can be mutated inline!
    let u = sim.units[slot as usize];
    let mt = sim.move_type_of(&u);
    let side = side_of(slot);
    let scripted = (u.flags & unit_flag::SCRIPTED) != 0;
    let w = st.width;
    let h = st.height;
    grid[..w * h].fill(NONE);
    grid[sy * w + sx] = 0;
    on_start();
    if !scripted {
        evaluate_cell(st, sim, sc, slot, sx, sy);
    }
    if move_cost(mt, sim.terrain_idx(st, sy * w + sx)) != 0xff && max_cost > 0 {
        const EMPTY: u16 = 0xffff;
        const MAX_STACK_CELLS: usize = 2048;
        if w * h <= MAX_STACK_CELLS {
            let mut head = [EMPTY; 256];
            let mut next_node = [EMPTY; MAX_STACK_CELLS];
            let mut cur_list = [0u16; 256];
            let start_idx = (sy * w + sx) as u16;
            head[0] = start_idx;
            next_node[start_idx as usize] = EMPTY;

            let mut d: u8 = 0;
            while d < max_cost {
                let mut cur_len = 0usize;
                let mut cur = head[d as usize];
                head[d as usize] = EMPTY;
                while cur != EMPTY {
                    if cur_len < cur_list.len() {
                        cur_list[cur_len] = cur;
                        cur_len += 1;
                    }
                    cur = next_node[cur as usize];
                }
                if cur_len == 0 {
                    break;
                }
                if cur_len > 1 {
                    for i in 1..cur_len {
                        let key = cur_list[i];
                        let mut j = i;
                        while j > 0 && cur_list[j - 1] > key {
                            cur_list[j] = cur_list[j - 1];
                            j -= 1;
                        }
                        cur_list[j] = key;
                    }
                }
                let mut changed = false;
                let mut next: u8 = 0xff;
                for ci in 0..cur_len {
                    let idx = cur_list[ci] as usize;
                    let y = idx / w;
                    let x = idx - y * w;
                    if !scripted && (x != sx || y != sy) && sim.enemy_adjacent(st, side, x, y) {
                        continue;
                    }
                    for dir in 0..4usize {
                        let (nx, ny, ni) = match dir {
                            0 => { if y == 0 { continue; } (x, y - 1, idx - w) }
                            1 => { if x + 1 >= w { continue; } (x + 1, y, idx + 1) }
                            2 => { if y + 1 >= h { continue; } (x, y + 1, idx + w) }
                            _ => { if x == 0 { continue; } (x - 1, y, idx - 1) }
                        };
                        if grid[ni] != NONE {
                            continue;
                        }
                        let c = move_cost(mt, sim.terrain_idx(st, ni));
                        if c == 0xff || (c as u16) + (d as u16) > (max_cost as u16) {
                            continue;
                        }
                        let occ = sim.unit_at[ni];
                        if occ != NONE && side_of(occ) != side {
                            continue;
                        }
                        let nv = c + d;
                        grid[ni] = nv;
                        next_node[ni] = head[nv as usize];
                        head[nv as usize] = ni as u16;
                        changed = true;
                        if nv < next {
                            next = nv;
                        }
                        evaluate_cell(st, sim, sc, slot, nx, ny);
                    }
                }
                d = next;
                if !changed {
                    break;
                }
            }
        } else {
            let mut d: u8 = 0;
            while d < max_cost {
                let mut changed = false;
                let mut next: u8 = 0xff;
                let du = d as usize;
                let min_y = sy.saturating_sub(du);
                let max_y = (sy + du).min(h - 1);
                let min_x = sx.saturating_sub(du);
                let max_x = (sx + du).min(w - 1);
                for y in min_y..=max_y {
                    let row = y * w;
                    for x in min_x..=max_x {
                        let idx = row + x;
                        let v = grid[idx];
                        if v != d {
                            continue;
                        }
                        if !scripted && (x != sx || y != sy) && sim.enemy_adjacent(st, side, x, y) {
                            continue;
                        }
                        for dir in 0..4usize {
                            let (nx, ny, ni) = match dir {
                                0 => { if y == 0 { continue; } (x, y - 1, idx - w) }
                                1 => { if x + 1 >= w { continue; } (x + 1, y, idx + 1) }
                                2 => { if y + 1 >= h { continue; } (x, y + 1, idx + w) }
                                _ => { if x == 0 { continue; } (x - 1, y, idx - 1) }
                            };
                            if grid[ni] != NONE {
                                continue;
                            }
                            let c = move_cost(mt, sim.terrain_idx(st, ni));
                            if c == 0xff || (c as u16) + (v as u16) > (max_cost as u16) {
                                continue;
                            }
                            let occ = sim.unit_at[ni];
                            if occ != NONE && side_of(occ) != side {
                                continue;
                            }
                            let nv = c + v;
                            grid[ni] = nv;
                            changed = true;
                            if nv < next {
                                next = nv;
                            }
                            evaluate_cell(st, sim, sc, slot, nx, ny);
                        }
                    }
                }
                d = next;
                if !changed {
                    break;
                }
            }
        }
    }
    sc.grid = grid;
}

fn find_foe(st: &StaticData, sim: &SimState, sc: &mut AiScratch, slot: u8, max_cost: u8) -> u8 {
    let u = sim.units[slot as usize];
    flood_move(
        st,
        sim,
        slot,
        (u.x as usize, u.y as usize),
        &mut sc.grid,
        BFS_FIND_FOE,
        max_cost,
        None,
        Some(&sc.foe_map),
        None,
        |_, _| {},
    )
}

fn approach(st: &StaticData, sim: &SimState, sc: &mut AiScratch, slot: u8, mp: u8, goal: (usize, usize)) {
    let u = sim.units[slot as usize];
    let r = walk_path(st, sim, slot, &sc.grid, (u.x as usize, u.y as usize), goal, mp);
    if !r.reached {
        let v = if sim.unit_at(st, r.stop.0, r.stop.1) != NONE { 50 } else { 30 };
        spread_influence(st, sim, sc, v, r.stop.0, r.stop.1);
    }
}

fn plan_attack_nearest(st: &StaticData, sim: &mut SimState, sc: &mut AiScratch, slot: u8, mp: u8) {
    if find_foe(st, sim, sc, slot, mp) != NONE {
        evaluate_reachable(st, sim, sc, slot, mp);
        return;
    }
    let e = find_foe(st, sim, sc, slot, 0xff);
    if e == NONE {
        let u = sim.units[slot as usize];
        sc.dest = Some((u.x as usize, u.y as usize));
        return;
    }
    let eu = sim.units[e as usize];
    let u = sim.units[slot as usize];
    let goal = (eu.x as usize, eu.y as usize);
    if flood_move(
        st,
        sim,
        slot,
        goal,
        &mut sc.grid,
        BFS_REACH,
        0xff,
        Some((u.x as usize, u.y as usize)),
        None,
        None,
        |_, _| {},
    ) != NONE
    {
        approach(st, sim, sc, slot, mp, goal);
        evaluate_reachable(st, sim, sc, slot, mp);
    }
}

/// Bit-exact port of `1cb6:ce50` (`aiTakeTurn`). Returns `(acted, left)`.
pub fn ai_take_turn(st: &StaticData, sim: &mut SimState, sc: &mut AiScratch, slot: u8) -> (bool, LeftList) {
    let mut u = sim.units[slot as usize];
    let scripted = (u.flags & unit_flag::SCRIPTED) != 0;
    let mp = if scripted { 100 } else { move_points(sim.officer_of(slot), &st.items) };
    if u.target != NONE && sim.units[u.target as usize].status != status::FIELD {
        u.target = NONE;
        u.mode = ai_mode::ATTACK_NEAREST;
        sim.units[slot as usize] = u;
    }
    if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
        return (false, LeftList::new());
    }
    ai_prepare(st, sim, sc, slot);
    match u.mode {
        ai_mode::MOVE_TO | ai_mode::MOVE_NO_ATTACK => {
            let goal = if u.target != NONE {
                let tu = sim.units[u.target as usize];
                (tu.x as usize, tu.y as usize)
            } else {
                (u.tx as usize, u.ty as usize)
            };
            if scripted {
                if flood_move(
                    st,
                    sim,
                    slot,
                    (u.x as usize, u.y as usize),
                    &mut sc.grid,
                    BFS_REACH,
                    0xff,
                    Some(goal),
                    None,
                    None,
                    |_, _| {},
                ) != NONE
                {
                    sc.dest = Some(goal);
                } else {
                    sc.dest = Some((u.x as usize, u.y as usize));
                    sim.units[slot as usize].tx = u.x;
                    sim.units[slot as usize].ty = u.y;
                }
            } else {
                let foe = find_foe(st, sim, sc, slot, mp);
                if u.target != NONE && u.target == foe {
                    spread_influence(st, sim, sc, 50, goal.0, goal.1);
                    evaluate_reachable(st, sim, sc, slot, mp);
                } else {
                    spread_influence(st, sim, sc, 30, goal.0, goal.1);
                    if flood_move(
                        st,
                        sim,
                        slot,
                        goal,
                        &mut sc.grid,
                        BFS_REACH,
                        0xff,
                        Some((u.x as usize, u.y as usize)),
                        None,
                        None,
                        |_, _| {},
                    ) != NONE
                    {
                        approach(st, sim, sc, slot, mp, goal);
                        evaluate_reachable(st, sim, sc, slot, mp);
                    } else {
                        plan_attack_nearest(st, sim, sc, slot, mp);
                    }
                }
            }
        }
        ai_mode::ATTACK_NEAREST => plan_attack_nearest(st, sim, sc, slot, mp),
        ai_mode::HOLD => {
            evaluate_reachable(st, sim, sc, slot, 0);
            sc.dest = Some((u.x as usize, u.y as usize));
        }
        ai_mode::WAIT => {
            if find_foe(st, sim, sc, slot, mp) != NONE {
                evaluate_reachable(st, sim, sc, slot, mp);
            } else {
                sc.dest = Some((u.x as usize, u.y as usize));
            }
        }
        _ => {}
    }

    let u_pos = (sim.units[slot as usize].x as usize, sim.units[slot as usize].y as usize);
    let has_route = if let Some(dest) = sc.dest {
        if dest != u_pos {
            walk_path(st, sim, slot, &sc.grid, dest, u_pos, 0xff).has_route
        } else {
            false
        }
    } else {
        false
    };

    // applyMove
    if let Some(dest) = sc.dest {
        if sim.units[slot as usize].status == status::FIELD && dest != u_pos && has_route {
            sim.unit_at[u_pos.1 * st.width + u_pos.0] = NONE;
            sim.units[slot as usize].x = dest.0 as u8;
            sim.units[slot as usize].y = dest.1 as u8;
            sim.unit_at[dest.1 * st.width + dest.0] = slot;
            sim.units[slot as usize].flags |= unit_flag::MOVED;
        }
    }
    {
        let u_now = &mut sim.units[slot as usize];
        if u_now.target == NONE
            && u_now.x == u_now.tx
            && u_now.y == u_now.ty
            && (u_now.mode == ai_mode::MOVE_TO || u_now.mode == ai_mode::MOVE_NO_ATTACK)
        {
            u_now.mode = ai_mode::WAIT;
        }
    }

    // attack or cast
    let mut left = LeftList::new();
    let u_now = sim.units[slot as usize];
    if (u_now.flags & unit_flag::SCRIPTED) == 0 && u_now.mode != ai_mode::MOVE_NO_ATTACK {
        if sc.tactic == NONE {
            if (u_now.flags & unit_flag::ACTED) == 0 {
                let mut list = [NONE; 28];
                let rt = CLASS_RANGE[sim.officer_of(slot).cls as usize];
                let n = units_in_range_into(
                    st,
                    sim,
                    slot,
                    rt,
                    u_now.x as usize,
                    u_now.y as usize,
                    false,
                    Some(&mut sc.foe_map),
                    &mut list,
                );
                let t = pick_target(&list[..n], sc.target);
                if t != NONE {
                    left = attack(st, sim, slot, t);
                }
            }
        } else {
            let (_ok, c_left) = cast_tactic(st, sim, slot, sc.tactic, sc.target);
            left = c_left;
        }
    }
    (true, left)
}

/// Bit-exact port of `1cb6:3e12` (`actionOrder`). Returns count written into `out`.
pub fn action_order(st: &StaticData, sim: &mut SimState, player_side: bool, out: &mut [u8; 30]) -> usize {
    let (lo, hi) = if player_side { (0usize, PLAYER_SLOTS) } else { (PLAYER_SLOTS, UNIT_SLOTS) };
    let mut taken = [false; UNIT_SLOTS];
    let mut n = 0usize;

    for pass in 0..3 {
        for i in lo..hi {
            if taken[i] {
                continue;
            }
            let u = &sim.units[i];
            let ok = match pass {
                0 => (u.x as usize) < st.width && (u.y as usize) < st.height && on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize),
                1 => is_weak(sim, u),
                _ => true,
            };
            if ok {
                taken[i] = true;
                out[n] = i as u8;
                sim.units[i].order = n as u8;
                n += 1;
            }
        }
    }
    n
}

/// Exact port of `web/src/direct.ts` (`executeDirectUnit`). Returns `(handled, left)`.
pub fn execute_direct_unit(
    st: &StaticData,
    sim: &mut SimState,
    sc: &mut AiScratch,
    action: &DirectAction,
) -> (bool, LeftList) {
    let slot = action.slot;
    if (slot as usize) >= PLAYER_SLOTS {
        return (false, LeftList::new());
    }
    let u = sim.units[slot as usize];
    if u.status != status::FIELD
        || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED | unit_flag::SCRIPTED)) != 0
        || action.kind == DirectKind::Auto
    {
        return (false, LeftList::new());
    }
    let dx = action.dest_x as usize;
    let dy = action.dest_y as usize;
    if dx >= st.width || dy >= st.height {
        return (false, LeftList::new());
    }
    let moving = action.dest_x != u.x || action.dest_y != u.y;
    if moving {
        if sim.unit_at(st, dx, dy) != NONE {
            return (false, LeftList::new());
        }
        let mp = move_points(sim.officer_of(slot), &st.items);
        flood_move(
            st,
            sim,
            slot,
            (u.x as usize, u.y as usize),
            &mut sc.grid,
            0,
            mp,
            None,
            None,
            None,
            |_, _| {},
        );
        if sc.grid[dy * st.width + dx] == NONE {
            return (false, LeftList::new());
        }
        sim.unit_at[u.y as usize * st.width + u.x as usize] = NONE;
        sim.units[slot as usize].x = action.dest_x;
        sim.units[slot as usize].y = action.dest_y;
        sim.unit_at[dy * st.width + dx] = slot;
        sim.units[slot as usize].flags |= unit_flag::MOVED;
    }

    let finish_wait = |sim: &mut SimState| {
        let u = &mut sim.units[slot as usize];
        u.mode = ai_mode::MOVE_NO_ATTACK;
        u.target = NONE;
        u.tx = NONE;
        if !moving {
            u.flags |= unit_flag::ACTED;
        }
    };

    let mut left = LeftList::new();
    match action.kind {
        DirectKind::Wait => finish_wait(sim),
        DirectKind::Attack => {
            let t = action.target;
            if (t as usize) >= PLAYER_SLOTS && (t as usize) < UNIT_SLOTS && sim.units[t as usize].status == status::FIELD {
                sim.units[slot as usize].mode = ai_mode::ATTACK_NEAREST;
                sim.units[slot as usize].target = t;
                let rt = CLASS_RANGE[sim.officer_of(slot).cls as usize];
                let mut list = [NONE; 28];
                let n = units_in_range_into(st, sim, slot, rt, dx, dy, false, None, &mut list);
                if list[..n].contains(&t) {
                    left = attack(st, sim, slot, t);
                } else {
                    finish_wait(sim);
                }
            } else {
                finish_wait(sim);
            }
        }
        DirectKind::Tactic => {
            let tid = action.id;
            let t = action.target;
            let o = *sim.officer_of(slot);
            let mp = sim.units[slot as usize].mp;
            let mut castable = [0u8; TACTIC_COUNT];
            let cn = castable_tactics_into(&o, mp, &st.learn, &mut castable);
            let valid_target = if tid >= 30 {
                true
            } else if tid >= 21 {
                (t as usize) < PLAYER_SLOTS && sim.units[t as usize].status == status::FIELD
            } else {
                (t as usize) >= PLAYER_SLOTS && (t as usize) < UNIT_SLOTS && sim.units[t as usize].status == status::FIELD
            };
            if (tid as usize) < TACTIC_COUNT && TACTIC_MP[tid as usize] <= mp && castable[..cn].contains(&tid) && valid_target {
                let range_ok = if tid >= 30 {
                    true
                } else {
                    let mut list = [NONE; 28];
                    let n = units_in_range_into(st, sim, slot, TACTIC_POWER[tid as usize] | 0x80, dx, dy, tid >= 21, None, &mut list);
                    list[..n].contains(&t)
                };
                if range_ok {
                    sim.units[slot as usize].mode = ai_mode::ATTACK_NEAREST;
                    let (ok, c_left) = cast_tactic(st, sim, slot, tid, if tid >= 30 { NONE } else { t });
                    if ok {
                        left = c_left;
                    } else {
                        finish_wait(sim);
                    }
                } else {
                    finish_wait(sim);
                }
            } else {
                finish_wait(sim);
            }
        }
        DirectKind::Item => {
            let idx = action.id;
            let item_id = if idx < 8 { sim.officer_of(slot).items[idx as usize] } else { NONE };
            if item_id == NONE {
                finish_wait(sim);
            } else if healing_item_spec(item_id).is_some() {
                if !use_healing_item(st, sim, slot, idx, action.target) {
                    finish_wait(sim);
                }
            } else if (0x22..=0x2a).contains(&item_id) {
                let (ok, b_left) = use_tactic_book_item(st, sim, slot, idx, action.target, false);
                if ok {
                    left = b_left;
                } else {
                    finish_wait(sim);
                }
            } else {
                finish_wait(sim);
            }
        }
        DirectKind::Pass => {
            let idx = action.id;
            let t = action.target;
            let item_id = if idx < 8 { sim.officer_of(slot).items[idx as usize] } else { NONE };
            if item_id != NONE
                && (t as usize) < PLAYER_SLOTS
                && t != slot
                && sim.units[t as usize].status == status::FIELD
                && (sim.units[slot as usize].x as i32 - sim.units[t as usize].x as i32).abs()
                    + (sim.units[slot as usize].y as i32 - sim.units[t as usize].y as i32).abs()
                    == 1
            {
                if let Some(free_idx) = sim.officer_of(t).items.iter().position(|&x| x == NONE) {
                    sim.officer_of_mut(t).items[free_idx] = item_id;
                    sim.officer_of_mut(slot).items[idx as usize] = NONE;
                    sim.units[slot as usize].flags |= unit_flag::ACTED;
                } else {
                    finish_wait(sim);
                }
            } else {
                finish_wait(sim);
            }
        }
        DirectKind::Auto => return (false, left),
    }
    (true, left)
}
