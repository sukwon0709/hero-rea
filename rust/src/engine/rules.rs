//! Bit-exact port of `web/src/engine/battle/rules.ts` (MAIN.EXE battle formulas & LCG RNG).

use super::types::*;

#[inline]
pub fn u16_wrap(v: i32) -> i32 {
    v & 0xffff
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rng {
    pub seed: u32,
}

impl Rng {
    #[inline]
    pub const fn new(seed: u32) -> Self {
        Self { seed }
    }

    #[inline]
    pub fn next(&mut self) -> i32 {
        self.seed = self.seed.wrapping_mul(0x41c64e6d).wrapping_add(0x3039);
        ((self.seed >> 16) & 0x7fff) as i32
    }

    #[inline]
    pub fn rand(&mut self, n: i32) -> i32 {
        let m = n & 0xffff;
        if m == 0 {
            return 0;
        }
        self.next() % m
    }
}

#[inline]
pub fn max_hp(o: &Officer) -> u16 {
    let c = o.cls as usize;
    let lv = o.level as i32;
    u16_wrap((10 * CLASS_HP_BASE[c] as i32 + CLASS_HP_GROWTH[c] as i32 * (lv - 1)) * 10) as u16
}

#[inline]
pub fn max_mp(o: &Officer) -> u16 {
    let prod = u16_wrap((o.level as i32 + 10) * 5);
    let v = u16_wrap(o.intel as i32 * prod) / 200;
    if v > 0x100 { 0xff } else { v as u16 }
}

#[inline]
fn best_item(o: &Officer, items: &[ItemInfo; 256], item_type: u8) -> i32 {
    let mut best = 0i32;
    for &id in &o.items {
        if id == NONE {
            continue;
        }
        let it = items[id as usize];
        if it.item_type == item_type && (it.value as i32) > best {
            best = it.value as i32;
        }
    }
    best
}

#[inline]
fn power(stat: i32, base: i32, morale: i32, level: i32, bonus: i32) -> i32 {
    let mut a = 4000 / (140 - stat);
    a = (a + 2 * base + morale) * (level + 10) / 10;
    a += (bonus * a) / 100;
    u16_wrap(a.max(1))
}

#[inline]
pub fn attack_power(o: &Officer, morale: u8, items: &[ItemInfo; 256]) -> i32 {
    power(
        o.force as i32,
        CLASS_ATTACK[o.cls as usize] as i32,
        morale as i32,
        o.level as i32,
        best_item(o, items, 0),
    )
}

#[inline]
pub fn defence_power(o: &Officer, morale: u8, items: &[ItemInfo; 256]) -> i32 {
    power(
        o.lead as i32,
        CLASS_DEFENCE[o.cls as usize] as i32,
        morale as i32,
        o.level as i32,
        best_item(o, items, 5),
    )
}

#[inline]
pub fn move_points(o: &Officer, items: &[ItemInfo; 256]) -> u8 {
    ((CLASS_MOVE[o.cls as usize] as i32 + best_item(o, items, 4)) & 0xff) as u8
}

#[inline]
pub fn class_group(cls: u8) -> u8 {
    cls / 3
}

#[inline]
fn beats(a: u8, b: u8) -> bool {
    (a == 0 && b == 1) || (a == 1 && b == 2) || (a == 2 && b == 0)
}

#[inline]
pub fn physical_damage(
    attack: i32,
    defence: i32,
    attacker_class: u8,
    defender_class: u8,
    defender_terrain: u8,
    defender_hp: u16,
    counter: bool,
) -> u16 {
    let ga = class_group(attacker_class);
    let gd = class_group(defender_class);
    let mut def = defence;
    if beats(ga, gd) {
        def -= def / 4;
    }
    if beats(gd, ga) {
        def += def / 4;
    }
    let half = def / 2;
    let mut dmg = if attack > half { attack - half } else { 0 };
    dmg = (dmg * (100 - terrain_defence(defender_terrain) as i32)) / 100;
    if counter {
        dmg /= 2;
    }
    if dmg <= 0 {
        dmg = 1;
    }
    dmg.min(defender_hp as i32) as u16
}

#[inline]
pub fn tactic_skill(o: &Officer) -> i32 {
    o.intel as i32 + u16_wrap(o.level as i32 * o.intel as i32) / 100
}

pub fn tactic_damage(
    rng: &mut Rng,
    kind: u8,
    element: u8,
    power: u8,
    caster: &Officer,
    target: &Officer,
    target_terrain: u8,
    weather: u8,
    target_hp: u16,
) -> u16 {
    let pc = tactic_skill(caster);
    let mut pt = tactic_skill(target) >> 2;
    let base = ((power as i32) * 4 + element as i32 + 2) * 100;
    let bonus = if kind == 2 {
        (u16_wrap(caster.level as i32 * caster.intel as i32) / 50 + caster.intel as i32) * 2
    } else {
        0
    };
    let mut dmg = u16_wrap(
        bonus - u16_wrap(target.level as i32 * target.intel as i32) / 50 - target.intel as i32
            + base,
    );
    let roll = rng.rand(pc) & 0xff;
    if resists_tactics(target.cls) {
        pt <<= 1;
        dmg /= 2;
    }
    if (element == 0 && target_terrain == TERRAIN_FOREST)
        || (element == 1 && WEATHER_TYPE[(weather as usize).min(5)] == RAIN)
    {
        dmg += dmg / 4;
    }
    dmg += rng.rand(u16_wrap(dmg) / 50);
    if kind == 2 && roll <= pt {
        return 0;
    }
    dmg.min(target_hp as i32) as u16
}

#[inline]
pub fn morale_loss(kind: u8, dmg: u16, defender_hp: u16, defender_level: u8, morale: u8) -> u8 {
    if dmg == defender_hp {
        return morale;
    }
    let mut loss = if kind == 1 {
        ((dmg as i32) / (defender_level as i32 + 5)) / 3
    } else if kind == 2 || kind == 3 {
        (dmg as i32) / 100
    } else {
        0
    };
    if loss == 0 && dmg != 0 {
        loss = 1;
    }
    loss.min(morale as i32) as u8
}

#[inline]
pub fn combat_exp(
    attacker_player: bool,
    attacker_level: u8,
    defender_level: u8,
    killed: bool,
    defender_slot: u8,
) -> u16 {
    if !attacker_player {
        return 0;
    }
    let al = attacker_level as i32;
    let dl = defender_level as i32;
    let mut e = if dl < al { 4 } else { (dl - al + 3) * 2 };
    if e >= 16 {
        e = 16;
    }
    let k = if killed {
        if defender_slot == 15 {
            48
        } else if dl > al {
            32
        } else {
            64 / (al - dl + 2)
        }
    } else {
        0
    };
    (e + k) as u16
}

#[inline]
pub fn counterattacks(
    rng: &mut Rng,
    kind: u8,
    defender: &Officer,
    attack_type: u8,
    dmg: u16,
    defender_hp: u16,
) -> bool {
    let mut c = false;
    if kind == 1 && CLASS_ATTACK_TYPE[defender.cls as usize] == 0 {
        let r = rng.rand(150);
        c = (defender.force as i32) > r;
    }
    if attack_type != 0 && attack_type != 2 && attack_type != 5 {
        c = false;
    }
    if dmg == defender_hp {
        c = false;
    }
    c
}

#[inline]
pub fn tactic_succeeds(rng: &mut Rng, caster: &Officer, target: &Officer, divisor: u8) -> bool {
    let pc = tactic_skill(caster);
    let mut pt = tactic_skill(target) / (divisor as i32);
    let r = rng.rand(pc);
    if resists_tactics(target.cls) {
        pt += pt;
    }
    r > pt
}

#[inline]
pub fn tactic_terrain_ok(element: u8, terrain: u8) -> bool {
    let row = TACTIC_TERRAIN[element as usize];
    row[0] == terrain || row[1] == terrain || row[2] == terrain || row[3] == terrain
}

pub fn castable_tactics_into(o: &Officer, mp: u8, learn: &[u8], out: &mut [u8; TACTIC_COUNT]) -> usize {
    let mut n = 0usize;
    let cls = o.cls as usize;
    for t in 0..TACTIC_COUNT {
        if learn[t * CLASS_COUNT + cls] <= o.level && TACTIC_MP[t] <= mp {
            out[n] = t as u8;
            n += 1;
        }
    }
    n
}

#[inline]
pub fn heal_kind(t: u8) -> u8 {
    if t >= 30 {
        if t > 32 { 1 } else { 2 }
    } else if t >= 27 {
        3
    } else if t >= 24 {
        1
    } else {
        2
    }
}

pub fn heal_amounts(
    rng: &mut Rng,
    power: u8,
    kind: u8,
    caster: Option<&Officer>,
    target: &Officer,
    target_morale: u8,
) -> (u16, u8) {
    let mut hp_res = 0u16;
    let mut m_res = 0u8;
    if (kind & 1) != 0 {
        let mut h = (power as i32 + 1) * 600;
        if let Some(c) = caster {
            h += u16_wrap(c.level as i32 * c.intel as i32) / 20;
        }
        h += rng.rand(u16_wrap(h) / 10);
        let missing = (max_hp(target) as i32) - (target.hp as i32);
        hp_res = h.min(missing).max(0) as u16;
    }
    if (kind & 2) != 0 {
        let mut m = (power as i32 + 3) * 10;
        if let Some(c) = caster {
            m += (c.level as i32) / 10;
        }
        m += rng.rand(m / 10);
        m_res = (100 - target_morale as i32).min(m & 0xff).max(0) as u8;
    }
    (hp_res, m_res)
}

#[inline]
pub fn morale_drop(caster: &Officer, target: &Officer, power: u8, target_morale: u8) -> u8 {
    let v = u16_wrap((caster.level as i32) / 10 + (power as i32 + 2) * 10 - (target.level as i32) / 10);
    v.min(target_morale as i32) as u8
}

#[inline]
pub fn try_cure(rng: &mut Rng, u: &mut Unit, lead: u8) -> bool {
    let chance = (lead as i32 + u.morale as i32) / 3;
    if (u.flags & unit_flag::CONFUSED) == 0 || u.status != status::FIELD {
        return false;
    }
    if rng.rand(100) < chance {
        u.flags &= !unit_flag::CONFUSED;
        return true;
    }
    false
}

#[inline]
pub fn set_morale(rng: &mut Rng, u: &mut Unit, lead: u8, value: i32) -> u8 {
    let old = u.morale as i32;
    u.morale = value.clamp(0, 100) as u8;
    if old > value {
        if value >= 0 && value < 30 && rng.rand(5) < 3 {
            u.flags |= unit_flag::CONFUSED;
            return 1; // confused
        }
        return 0;
    }
    if old < value || value == 100 {
        return if try_cure(rng, u, lead) { 2 } else { 0 };
    }
    0
}

#[inline]
pub fn must_leave(o: &Officer, u: &Unit) -> bool {
    o.hp == 0 || ((u.flags & unit_flag::CONFUSED) != 0 && u.morale == 0)
}

pub struct RegenResult {
    pub hp: u16,
    pub morale: Option<i32>,
    pub band_mp: u8,
}

pub fn regenerate(
    rng: &mut Rng,
    o: &Officer,
    morale: u8,
    on_field: bool,
    terrain: u8,
    cls12_level: Option<u8>,
) -> RegenResult {
    let mut heal = (rng.rand(11) + 15) * 10;
    let mut gain = (o.lead as i32) / 10 + rng.rand(5) + 1;
    let mut res = RegenResult {
        hp: o.hp,
        morale: None,
        band_mp: 0,
    };
    if !on_field {
        return res;
    }
    let max = max_hp(o) as i32;
    let ohp = o.hp as i32;
    let m = morale as i32;
    if max > heal + ohp && heal + ohp + 10 > max {
        heal = max - ohp;
    }
    if m + gain < 100 && m + gain + 10 > 100 {
        gain = 100 - m;
    }
    let mut what = if terrain == 8 || terrain == 13 {
        3
    } else if terrain == 14 {
        1
    } else {
        0
    };
    for &id in &o.items {
        if id == 0x37 {
            what |= 2;
        } else if id == 0x38 {
            what |= 1;
        } else if id == 8 {
            what |= 3;
        }
    }
    if (what & 1) != 0 {
        res.hp = (ohp + heal).min(max) as u16;
    }
    if (what & 2) != 0 {
        res.morale = Some(m + gain);
    }
    if let Some(lv) = cls12_level {
        res.band_mp = (lv / 10) + 1;
    }
    res
}

#[inline]
pub fn gain_exp(o: &mut Officer, id: u16, mut total: i32) -> u8 {
    let k = id & 0xf1ff;
    if (0x100..=0x15f).contains(&k) || o.level >= 99 {
        return 0;
    }
    let mut levels = 0i32;
    if total >= 100 {
        levels = total / 100;
        total -= levels * 100;
        o.level = ((o.level as i32 + levels) & 0xff) as u8;
    }
    o.exp = (total & 0xff) as u8;
    levels as u8
}

/// Exact MAIN.EXE start-of-turn weather step (1cb6:4cac): step toward rand(6), wrapping 0<->5.
#[inline]
pub fn next_weather(rng: &mut Rng, mut w: u8) -> u8 {
    let r = rng.rand(6) as u8;
    if w > r {
        w = w.saturating_sub(1);
    } else if w < r {
        w = w.saturating_add(1);
    }
    if w == 0 {
        5
    } else if w == 5 {
        0
    } else {
        w
    }
}
