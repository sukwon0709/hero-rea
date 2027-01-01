//! Bit-exact port of `web/src/engine/battle/combat.ts` (fight, attack, castTactic, items, unitLeaves).

use super::hex::*;
use super::rules::*;
use super::types::*;

#[derive(Clone, Copy, Debug)]
pub struct LeftList {
    pub slots: [u8; 8],
    pub len: usize,
}

impl LeftList {
    pub const fn new() -> Self {
        Self {
            slots: [NONE; 8],
            len: 0,
        }
    }

    #[inline]
    pub fn push(&mut self, slot: u8) {
        if self.len < self.slots.len() {
            self.slots[self.len] = slot;
            self.len += 1;
        }
    }

    #[inline]
    pub fn extend_from(&mut self, other: &LeftList) {
        for i in 0..other.len {
            self.push(other.slots[i]);
        }
    }

    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        &self.slots[..self.len]
    }
}

#[inline]
pub fn add_exp(st: &StaticData, sim: &mut SimState, slot: u8, gained: u16) {
    let oid = sim.units[slot as usize].officer as usize;
    let id = if oid < st.officer_ids.len() {
        st.officer_ids[oid]
    } else {
        oid as u16
    };
    let o = &mut sim.officers[oid];
    let total = o.exp as i32 + gained as i32;
    gain_exp(o, id, total);
}

/// Bit-exact port of `1cb6:e91a` (`fight`).
pub fn fight(
    st: &StaticData,
    sim: &mut SimState,
    a: u8,
    d: u8,
    kind: u8,
    param: u8,
) -> LeftList {
    let a_idx = a as usize;
    let d_idx = d as usize;
    let oa_snap = *sim.officer_of(a);
    let od_snap = *sim.officer_of(d);
    let a_morale = sim.units[a_idx].morale;
    let d_morale = sim.units[d_idx].morale;
    let hp = od_snap.hp;
    let terrain = sim.terrain_at(st, sim.units[d_idx].x as usize, sim.units[d_idx].y as usize);

    // Archer volley RNG draws (1cb6:eab5)
    if kind == 1 && param != 7 && oa_snap.cls >= 3 && oa_snap.cls <= 5 {
        let passes = if st.closeup { 2 } else { 4 };
        for _ in 0..passes {
            for _ in 0..4 {
                sim.rng.rand(16);
            }
        }
    }

    let damage = if kind == 1 {
        physical_damage(
            attack_power(&oa_snap, a_morale, &st.items),
            defence_power(&od_snap, d_morale, &st.items),
            oa_snap.cls,
            od_snap.cls,
            terrain,
            hp,
            param == 7,
        )
    } else {
        tactic_damage(
            &mut sim.rng,
            kind,
            param >> 4,
            param & 0xf,
            &oa_snap,
            &od_snap,
            terrain,
            sim.weather,
            hp,
        )
    };

    let loss = morale_loss(kind, damage, hp, od_snap.level, d_morale);
    let gained = combat_exp(side_of(a), oa_snap.level, od_snap.level, damage == hp, d);
    if (sim.units[a_idx].flags & unit_flag::VISIBLE) == 0 {
        sim.units[a_idx].flags |= unit_flag::VISIBLE;
    }
    let mut counter = counterattacks(&mut sim.rng, kind, &od_snap, param, damage, hp);

    // ec82
    let new_hp = (hp.saturating_sub(damage)).min(max_hp(&od_snap));
    sim.officer_of_mut(d).hp = new_hp;
    if damage != hp {
        let mut du = sim.units[d_idx];
        set_morale(&mut sim.rng, &mut du, od_snap.lead, d_morale as i32 - loss as i32);
        sim.units[d_idx] = du;
    }
    add_exp(st, sim, a, gained);
    if new_hp == 0 || (sim.units[d_idx].flags & unit_flag::CONFUSED) != 0 {
        counter = false;
    }

    let mut left = LeftList::new();
    if counter && param != 7 {
        let c_left = fight(st, sim, d, a, 1, 7);
        left.extend_from(&c_left);
    } else if must_leave(sim.officer_of(d), &sim.units[d_idx]) {
        left.push(d);
    }
    left
}

pub fn attack(st: &StaticData, sim: &mut SimState, a: u8, d: u8) -> LeftList {
    let atk_type = CLASS_ATTACK_TYPE[sim.officer_of(a).cls as usize];
    let left = fight(st, sim, a, d, 1, atk_type);
    sim.units[a as usize].flags |= unit_flag::ACTED;
    left
}

/// Bit-exact port of `1cb6:8504` (`unitLeaves`).
pub fn unit_leaves(st: &StaticData, sim: &mut SimState, slot: u8) {
    let u = &mut sim.units[slot as usize];
    if u.status != status::FIELD {
        return;
    }
    let idx = u.y as usize * st.width + u.x as usize;
    sim.unit_at[idx] = NONE;
    u.status = status::RETREATED;
    for i in 0..UNIT_SLOTS {
        let o = &mut sim.units[i];
        if o.target == slot && o.mode == ai_mode::MOVE_TO {
            o.target = NONE;
            o.mode = ai_mode::ATTACK_NEAREST;
        }
    }
}

#[inline]
pub fn heal_useful(kind: u8, o: &Officer, morale: u8, confused: bool) -> bool {
    let full = max_hp(o) == o.hp;
    if kind == 1 && full {
        return false;
    }
    if kind == 2 && morale == 100 && !confused {
        return false;
    }
    if kind == 3 && full && morale == 100 && !confused {
        return false;
    }
    true
}

fn apply_heal(sim: &mut SimState, slot: u8, power: u8, kind: u8, caster: Option<&Officer>) {
    let idx = slot as usize;
    if sim.units[idx].status != status::FIELD {
        return;
    }
    let o_snap = *sim.officer_of(slot);
    let morale = sim.units[idx].morale;
    let (h_hp, h_m) = heal_amounts(&mut sim.rng, power, kind, caster, &o_snap, morale);
    if (kind & 1) != 0 {
        let m = max_hp(&o_snap);
        sim.officer_of_mut(slot).hp = o_snap.hp.saturating_add(h_hp).min(m);
    }
    if (kind & 2) != 0 {
        let mut u = sim.units[idx];
        set_morale(&mut sim.rng, &mut u, o_snap.lead, morale as i32 + h_m as i32);
        sim.units[idx] = u;
    }
}

/// Bit-exact port of `1cb6:b2d6` (`castTactic`). Returns `(ok, left)`.
pub fn cast_tactic(
    st: &StaticData,
    sim: &mut SimState,
    caster: u8,
    t: u8,
    target: u8,
) -> (bool, LeftList) {
    let mut left = LeftList::new();
    let c_idx = caster as usize;
    if (t as usize) >= TACTIC_COUNT || TACTIC_MP[t as usize] > sim.units[c_idx].mp {
        return (false, left);
    }
    let oc = *sim.officer_of(caster);
    let p = TACTIC_POWER[t as usize];
    let mut ok = false;

    if t <= 14 {
        let e = t / 5;
        if e == 0 && WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN {
            return (false, left);
        }
        if target == NONE {
            return (false, left);
        }
        let tx = sim.units[target as usize].x as usize;
        let ty = sim.units[target as usize].y as usize;
        if !tactic_terrain_ok(e, sim.terrain_at(st, tx, ty)) {
            return (false, left);
        }
        let param = (e << 4) | p;
        let h_left = fight(st, sim, caster, target, 2, param);
        left.extend_from(&h_left);
        if t % 5 >= 3 {
            for dir in 0..4usize {
                let Some((nx, ny)) = neighbour(st, tx, ty, dir) else {
                    continue;
                };
                if !tactic_terrain_ok(e, sim.terrain_at(st, nx, ny)) {
                    continue;
                }
                let v = sim.unit_at(st, nx, ny);
                if v == NONE || side_of(v) == side_of(caster) {
                    continue;
                }
                let h2_left = fight(st, sim, caster, v, 2, param);
                left.extend_from(&h2_left);
            }
        }
        ok = true;
    } else if t <= 17 {
        if target == NONE {
            return (false, left);
        }
        let try_confuse = |sim: &mut SimState, left: &mut LeftList, slot: u8| {
            let ot = *sim.officer_of(slot);
            if tactic_succeeds(&mut sim.rng, &oc, &ot, 2) {
                sim.units[slot as usize].flags |= unit_flag::CONFUSED;
                if must_leave(sim.officer_of(slot), &sim.units[slot as usize]) {
                    left.push(slot);
                }
            }
        };
        try_confuse(sim, &mut left, target);
        if t == 17 {
            let tx = sim.units[target as usize].x as usize;
            let ty = sim.units[target as usize].y as usize;
            for dir in 0..4usize {
                let Some((nx, ny)) = neighbour(st, tx, ty, dir) else {
                    continue;
                };
                let v = sim.unit_at(st, nx, ny);
                if v != NONE && side_of(v) != side_of(caster) {
                    try_confuse(sim, &mut left, v);
                }
            }
        }
        ok = true;
    } else if t <= 20 {
        if target == NONE {
            return (false, left);
        }
        ok = true;
        let ot = *sim.officer_of(target);
        if tactic_succeeds(&mut sim.rng, &oc, &ot, 4) {
            let tm = sim.units[target as usize].morale;
            let drop = morale_drop(&oc, &ot, p, tm);
            let mut tu = sim.units[target as usize];
            set_morale(&mut sim.rng, &mut tu, ot.lead, tm as i32 - drop as i32);
            sim.units[target as usize] = tu;
            if must_leave(sim.officer_of(target), &sim.units[target as usize]) {
                left.push(target);
            }
        }
    } else if t <= 29 {
        if target == NONE {
            return (false, left);
        }
        let kind = heal_kind(t);
        let tu = sim.units[target as usize];
        let ot = sim.officer_of(target);
        if !heal_useful(kind, ot, tu.morale, (tu.flags & unit_flag::CONFUSED) != 0) {
            return (false, left);
        }
        apply_heal(sim, target, p, kind, Some(&oc));
        ok = true;
    } else if t <= 35 {
        let sub = (t - 30) % 3;
        let kind = heal_kind(t);
        let cx = sim.units[c_idx].x as usize;
        let cy = sim.units[c_idx].y as usize;
        let mut list = [NONE; 28];
        let n = units_in_range_into(st, sim, caster, sub | 0x80, cx, cy, true, None, &mut list);
        if n == 0 {
            return (false, left);
        }
        for i in 0..n {
            apply_heal(sim, list[i], sub, kind, Some(&oc));
        }
        ok = true;
    }

    if ok {
        if t >= 15 {
            let bonus = if (21..=29).contains(&t) && (oc.cls == 12 || oc.cls == 18) {
                12
            } else {
                8
            };
            add_exp(st, sim, caster, bonus);
        }
        sim.units[c_idx].mp -= TACTIC_MP[t as usize];
        sim.units[c_idx].flags |= unit_flag::ACTED;
    }
    (ok, left)
}

#[derive(Clone, Copy, Debug)]
pub struct HealingItemSpec {
    pub kind: u8,       // 1 = HP, 2 = morale, 3 = both
    pub power: u8,      // 0..2
    pub area: bool,
    pub range_shape: u8,
    pub base_hp: u16,
}

#[inline]
pub fn healing_item_spec(id: u8) -> Option<HealingItemSpec> {
    if (0x1b..=0x20).contains(&id) {
        let power = id % 3;
        let kind = if id >= 0x1e { 1 } else { 2 };
        return Some(HealingItemSpec {
            kind,
            power,
            area: false,
            range_shape: power | 0x80,
            base_hp: if kind == 1 { (power as u16 + 1) * 600 } else { 0 },
        });
    }
    if (0x2e..=0x33).contains(&id) {
        let power = (id - 0x2e) % 3;
        let kind = if id >= 0x31 { 2 } else { 1 };
        return Some(HealingItemSpec {
            kind,
            power,
            area: true,
            range_shape: power | 0x80,
            base_hp: if kind == 1 { (power as u16 + 1) * 600 } else { 0 },
        });
    }
    if (0x34..=0x36).contains(&id) {
        let power = id - 0x34;
        return Some(HealingItemSpec {
            kind: 3,
            power,
            area: false,
            range_shape: power | 0x80,
            base_hp: (power as u16 + 1) * 600,
        });
    }
    None
}

pub fn use_healing_item(
    st: &StaticData,
    sim: &mut SimState,
    user_slot: u8,
    item_idx: u8,
    target_slot: u8,
) -> bool {
    let u = sim.units[user_slot as usize];
    if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
        return false;
    }
    if item_idx >= 8 {
        return false;
    }
    let item_id = sim.officer_of(user_slot).items[item_idx as usize];
    let Some(spec) = healing_item_spec(item_id) else {
        return false;
    };
    let mut list = [NONE; 28];
    let n = units_in_range_into(
        st,
        sim,
        user_slot,
        spec.range_shape,
        u.x as usize,
        u.y as usize,
        true,
        None,
        &mut list,
    );
    if spec.area {
        if n == 0 {
            return false;
        }
        for i in 0..n {
            apply_heal(sim, list[i], spec.power, spec.kind, None);
        }
        sim.officer_of_mut(user_slot).items[item_idx as usize] = NONE;
        sim.units[user_slot as usize].flags |= unit_flag::ACTED;
        return true;
    }
    if (target_slot as usize) >= UNIT_SLOTS {
        return false;
    }
    let tu = sim.units[target_slot as usize];
    if tu.status != status::FIELD || side_of(target_slot) != side_of(user_slot) {
        return false;
    }
    if !list[..n].contains(&target_slot) {
        return false;
    }
    if !heal_useful(
        spec.kind,
        sim.officer_of(target_slot),
        tu.morale,
        (tu.flags & unit_flag::CONFUSED) != 0,
    ) {
        return false;
    }
    apply_heal(sim, target_slot, spec.power, spec.kind, None);
    sim.officer_of_mut(user_slot).items[item_idx as usize] = NONE;
    sim.units[user_slot as usize].flags |= unit_flag::ACTED;
    true
}

pub fn use_tactic_book_item(
    st: &StaticData,
    sim: &mut SimState,
    user_slot: u8,
    item_idx: u8,
    target_slot: u8,
    non_lethal_only: bool,
) -> (bool, LeftList) {
    let mut left = LeftList::new();
    let u = sim.units[user_slot as usize];
    if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
        return (false, left);
    }
    if item_idx >= 8 {
        return (false, left);
    }
    let o_snap = *sim.officer_of(user_slot);
    let id = o_snap.items[item_idx as usize];
    if !(0x22..=0x2a).contains(&id) {
        return (false, left);
    }
    let element = 2 - (id - 0x22) / 3;
    let power = (id - 0x22) % 3;
    if element == 0 && WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN {
        return (false, left);
    }
    if (target_slot as usize) >= UNIT_SLOTS {
        return (false, left);
    }
    let tu = sim.units[target_slot as usize];
    if tu.status != status::FIELD || side_of(target_slot) == side_of(user_slot) {
        return (false, left);
    }
    let mut list = [NONE; 28];
    let n = units_in_range_into(
        st,
        sim,
        user_slot,
        power | 0x80,
        u.x as usize,
        u.y as usize,
        false,
        None,
        &mut list,
    );
    if !list[..n].contains(&target_slot) {
        return (false, left);
    }
    let terr = sim.terrain_at(st, tu.x as usize, tu.y as usize);
    if !tactic_terrain_ok(element, terr) {
        return (false, left);
    }
    if !non_lethal_only {
        // Bit-exact MAIN.EXE 1cb6:e91a (kind=3) -> 1cb6:ec82: sets Visible, calls setMorale (confusion + RNG), computes mustLeave.
        let h_left = fight(st, sim, user_slot, target_slot, 3, (element << 4) | power);
        left.extend_from(&h_left);
        sim.officer_of_mut(user_slot).items[item_idx as usize] = NONE;
        sim.units[user_slot as usize].flags |= unit_flag::ACTED;
        return (true, left);
    }

    let ot_snap = *sim.officer_of(target_slot);
    let hp_before = ot_snap.hp;
    if hp_before <= 1 {
        return (false, left);
    }
    let dmg_raw = tactic_damage(
        &mut sim.rng,
        3,
        element,
        power,
        &o_snap,
        &ot_snap,
        terr,
        sim.weather,
        hp_before,
    );
    let dmg = dmg_raw.min(hp_before.saturating_sub(1));
    let m_loss_raw = morale_loss(3, dmg, hp_before, ot_snap.level, tu.morale);
    let m_loss = m_loss_raw.min(tu.morale.saturating_sub(1));
    let gained = combat_exp(side_of(user_slot), o_snap.level, ot_snap.level, false, target_slot);

    if (sim.units[user_slot as usize].flags & unit_flag::VISIBLE) == 0 {
        sim.units[user_slot as usize].flags |= unit_flag::VISIBLE;
    }
    sim.officer_of_mut(target_slot).hp = hp_before.saturating_sub(dmg).max(1);
    if m_loss > 0 {
        let mut du = sim.units[target_slot as usize];
        let target_m = (du.morale.saturating_sub(m_loss)).max(1) as i32;
        set_morale(&mut sim.rng, &mut du, ot_snap.lead, target_m);
        sim.units[target_slot as usize] = du;
    }
    add_exp(st, sim, user_slot, gained);
    sim.officer_of_mut(user_slot).items[item_idx as usize] = NONE;
    sim.units[user_slot as usize].flags |= unit_flag::ACTED;
    (true, left)
}
