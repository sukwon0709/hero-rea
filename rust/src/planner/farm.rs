//! Dedicated Zero-Item Recovery-Shuttle & Full-Clock Farm Controller.
//!
//! Pure `MAIN.EXE` physics — zero hardcoding of battles, maps, officers, or coordinates:
//! 1. `effective_sandbag_slot` / `should_protect_sandbag_now`: dynamically tracks the active
//!    sandbag across 30–50 turn playouts without handicapping early Phase-A combat.
//! 2. `generate_rec_shuttle_turn`: complete 3-stage closed-loop controller for 0-item / 0-healer
//!    recovery-terrain maps (`마을`=8 / `성`=13 / `병영`=14, +150..250 HP/turn):
//!    - Stage 1 (Phase A, `non_sb_foes > 0`): Recovery-tile anchored 1-by-1 `WAIT` pulling,
//!      exact deterministic incoming-damage zero-death survival gate, free recovery-tile healing
//!      shuttles, non-ending mini-boss duels, and focus-fire softening -> under-leveled VIP /
//!      core-climber guaranteed kill-funneling.
//!    - Stage 2 (Phase B, `non_sb_foes == 0 && allow_farm`): High-yield full-clock EXP engine
//!      using exact deterministic `physical_damage` + `morale_loss`, `is_weak()` (`hp <= 40%` or
//!      `morale < 40`) recovery-tile luring, `#15..#35` 0-dmg tactics, `#0/#5` ranged tactics,
//!      safe `HOLD`/`on_rec` boss pokes, immortal recovery-tile counterattack tanking, and
//!      zero-counter archer boxing.
//!    - Stage 3 (Closeout, `rem_left <= stop_buf || !allow_farm`): Collects final sandbag kill EXP
//!      then triggers instant-win duel or full-force boss/rout finish cleanly before the clock.

use crate::engine::ai::{is_weak, on_recovery_terrain_sim, AiScratch};
use crate::engine::combat::{heal_useful, healing_item_spec};
use crate::engine::hex::{units_in_range_into, SimState, StaticData};
use crate::engine::rules::{
    attack_power, castable_tactics_into, combat_exp, defence_power, max_hp, morale_loss, move_points,
    physical_damage, tactic_terrain_ok,
};
use crate::engine::types::*;
use crate::planner::candidates::reachable_tiles;
use crate::planner::context::{
    distance_map_to_with_overrides, get_alive_enemies, get_alive_ours, manhattan,
    resolve_execution_order, BattleCtx, PlannerInput,
};

#[inline]
fn is_protected_defect_target(inp: &PlannerInput, sim: &SimState, es: u8, rem_left: i32) -> bool {
    rem_left > 1
        && inp.duels.iter().any(|d| {
            (d.is_defect || d.is_map_unlock)
                && d.enemy_slot == es
                && sim.units[d.ally_slot as usize].status == status::FIELD
        })
}

/// Dynamically resolves the active sandbag slot on the live `sim` state so 30–50 turn playouts
/// never lose their sandbag when the Turn-1 sandbag dies or gets cleared during Phase A.
pub fn effective_sandbag_slot(inp: &PlannerInput, sim: &SimState, ctx: &BattleCtx) -> u8 {
    let st = &inp.st;
    let alive = get_alive_enemies(sim);
    if alive.is_empty() {
        return NONE;
    }
    let mut non_boss: [u8; 30] = [NONE; 30];
    let mut nb_len = 0usize;
    for &es in &alive {
        if inp.rout_victory_only || es != ctx.boss_slot {
            non_boss[nb_len] = es;
            nb_len += 1;
        }
    }
    let early_zero_battery = !ctx.has_band_unit && !ctx.has_area_heal;
    let ctx_sb_is_defect_boss = ctx.sandbag_slot != NONE
        && ctx.sandbag_slot == ctx.boss_slot
        && !inp.rout_victory_only
        && inp.duels.iter().any(|d| {
            d.is_defect
                && d.enemy_slot == ctx.sandbag_slot
                && sim.units[d.ally_slot as usize].status == status::FIELD
        });
    if nb_len == 1 && (early_zero_battery || ctx_sb_is_defect_boss) {
        return non_boss[0];
    }
    if !early_zero_battery
        && !ctx_sb_is_defect_boss
        && ctx.sandbag_slot != NONE
        && sim.units[ctx.sandbag_slot as usize].status == status::FIELD
    {
        return ctx.sandbag_slot;
    }
    if nb_len > 0 {
        let mut best = non_boss[0];
        let mut best_sc = i32::MIN;
        for &es in &non_boss[..nb_len] {
            let eu = &sim.units[es as usize];
            let eo = sim.officer_of(es);
            let on_rec = on_recovery_terrain_sim(st, sim, eu.x as usize, eu.y as usize);
            let is_harmless = eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17;
            let is_archer = (3..=5).contains(&eo.cls);
            let mut sc = if is_harmless {
                4_000 + (eo.level as i32) * 80
            } else if is_archer {
                2_800 + (eo.level as i32) * 80 - (eo.force as i32) * 2
            } else {
                -(eo.force as i32) * 4 - (eo.level as i32) * 10
            };
            if on_rec {
                sc += if is_harmless || is_archer { 1_600 } else { 900 };
            }
            if eu.mode == ai_mode::HOLD {
                if on_rec || is_harmless || is_archer {
                    sc += 650;
                } else if !ctx.all_rec_coords.is_empty() && !ctx.has_band_unit {
                    sc -= 450; // Off-rec HOLD melee cannot retreat to a recovery tile to heal
                }
            }
            if sc > best_sc {
                best_sc = sc;
                best = es;
            }
        }
        return best;
    }
    if !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
    {
        ctx.boss_slot
    } else {
        alive[0]
    }
}

/// Returns true if `es` MUST be spared right now when `spare_sandbag` is active.
/// Never handicaps early Phase-A combat by sparing an active damage-dealing enemy while 2+
/// non-boss enemies remain; automatically locks onto Band/Supply/HOLD, a passive WAIT Archer
/// once `<= 2` non-bosses remain, or the last surviving non-boss enemy!
pub fn should_protect_sandbag_now(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    es: u8,
    eff_sb: u8,
) -> bool {
    should_protect_sandbag_now_masked(inp, sim, ctx, es, eff_sb, 0, 0)
}

fn should_protect_sandbag_now_masked(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    es: u8,
    eff_sb: u8,
    dead_mask: u32,
    awake_wait_mask: u32,
) -> bool {
    let alive: Vec<u8> = get_alive_enemies(sim)
        .into_iter()
        .filter(|&e| ((dead_mask >> e) & 1) == 0)
        .collect();
    if alive.len() <= 1 {
        return true;
    }
    if !inp.rout_victory_only && es == ctx.boss_slot {
        return true;
    }
    if es != eff_sb {
        return false;
    }
    if ctx.has_band_unit || ctx.has_area_heal {
        return true;
    }
    let non_boss_cnt = alive
        .iter()
        .filter(|&&e| inp.rout_victory_only || e != ctx.boss_slot)
        .count();
    if non_boss_cnt <= 1 {
        return true;
    }
    let eu = &sim.units[es as usize];
    let eo = sim.officer_of(es);
    if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17 || eu.mode == ai_mode::HOLD {
        return true;
    }
    let is_engaged = ((awake_wait_mask >> es) & 1) != 0
        || eu.mode == ai_mode::MOVE_TO
        || eu.mode == ai_mode::ATTACK_NEAREST;
    (3..=5).contains(&eo.cls) && (non_boss_cnt <= 2 || (non_boss_cnt <= 3 && !is_engaged))
}

/// Conservative upper bound on offensive tactic damage from `caster` to `target` (pure MAIN.EXE formula).
#[inline]
fn est_tactic_damage(
    caster: &Officer,
    target: &Officer,
    tid: u8,
    target_terr: u8,
    weather: u8,
    upper_bound: bool,
) -> i32 {
    let elem = tid / 5;
    let p = TACTIC_POWER[tid as usize] as i32;
    let base = (p * 4 + elem as i32 + 2) * 100
        + ((caster.level as i32 * caster.intel as i32) / 50 + caster.intel as i32) * 2
        - (target.level as i32 * target.intel as i32) / 50
        - target.intel as i32;
    let mut dmg = base.max(60);
    if resists_tactics(target.cls) {
        dmg /= 2;
    }
    if (elem == 0 && target_terr == TERRAIN_FOREST)
        || (elem == 1 && WEATHER_TYPE[(weather as usize).min(5)] == RAIN)
    {
        dmg += dmg / 4;
    }
    if upper_bound {
        dmg + (dmg / 25) + 12
    } else {
        dmg
    }
}

/// Conservative upper bound on offensive tactic-book damage (`kind == 3` in MAIN.EXE: `bonus == 0`).
#[inline]
fn est_book_damage(
    caster: &Officer,
    target: &Officer,
    elem: u8,
    p: u8,
    target_terr: u8,
    weather: u8,
    upper_bound: bool,
) -> i32 {
    let base = ((p as i32) * 4 + elem as i32 + 2) * 100
        - (target.level as i32 * target.intel as i32) / 50
        - target.intel as i32;
    let mut dmg = base.max(60);
    if resists_tactics(target.cls) {
        dmg /= 2;
    }
    if (elem == 0 && target_terr == TERRAIN_FOREST)
        || (elem == 1 && WEATHER_TYPE[(weather as usize).min(5)] == RAIN)
    {
        dmg += dmg / 4;
    }
    let _ = caster;
    if upper_bound {
        dmg + (dmg / 20) + 18
    } else {
        dmg
    }
}

/// Exact worst-case enemy-phase incoming damage at `(tx, ty)` for `my_slot`, excluding enemies in `dead_mask`.
/// Returns `(total_inc, active_inc, wake_wait_cnt, attackers_cnt, fast_inc)`.
fn tile_threat(
    st: &StaticData,
    sim: &SimState,
    alive_enemies: &[u8],
    dead_mask: u32,
    awake_wait_mask: u32,
    my_slot: u8,
    tx: usize,
    ty: usize,
) -> (i32, i32, u8, u8, i32) {
    let u = &sim.units[my_slot as usize];
    let o = sim.officer_of(my_slot);
    let my_def = defence_power(o, u.morale, &st.items);
    let my_mp = move_points(o, &st.items) as usize;
    let tidx = ty * st.width + tx;
    let tdef_terr = sim.terrain_idx(st, tidx);
    let mut total_inc = 0i32;
    let mut active_inc = 0i32;
    let mut wake_cnt = 0u8;
    let mut atk_cnt = 0u8;
    let mut fast_inc = 0i32;
    let mut cbuf = [0u8; TACTIC_COUNT];

    // Count physically open orthogonal neighbor tiles around (tx, ty) (at most 4 orthogonal melee units can hit 1 tile!)
    let mut open_ortho = 0usize;
    for &(dx, dy) in &[(1isize, 0isize), (-1, 0), (0, 1), (0, -1)] {
        let nx = tx as isize + dx;
        let ny = ty as isize + dy;
        if nx >= 0 && ny >= 0 && (nx as usize) < st.width && (ny as usize) < st.height {
            let terr = sim.terrain_at(st, nx as usize, ny as usize);
            if terr != 5 && terr != 6 && terr != 11 {
                open_ortho += 1;
            }
        }
    }
    let ortho_cap = open_ortho.clamp(1, 4);
    let mut ortho_threats: [(i32, bool, bool); 16] = [(0, false, false); 16]; // (dmg, is_active, is_fast)
    let mut ortho_len = 0usize;

    for &es in alive_enemies {
        if ((dead_mask >> es) & 1) != 0 {
            continue;
        }
        let eu = &sim.units[es as usize];
        if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
            continue;
        }
        let eo = sim.officer_of(es);
        if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17 {
            continue;
        }
        let ex = eu.x as usize;
        let ey = eu.y as usize;
        let d = manhattan(tx, ty, ex, ey);
        let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
        let e_cr = CLASS_RANGE[eo.cls as usize];
        let e_mp = if eu.mode == ai_mode::HOLD {
            0usize
        } else {
            move_points(eo, &st.items) as usize
        };
        let e_phys_rng = match e_cr {
            NONE => 0usize,
            0 => 1usize,
            1 | 2 => 2usize,
            3 => 3usize,
            _ => 4usize,
        };

        // Determine if enemy can hit (tx, ty) physically (exact CLASS_RANGE including diagonal cls=1/2/10/11/13/14/16!)
        let phys_hits = if e_cr == NONE {
            false
        } else if e_at == 1 {
            if eu.mode == ai_mode::HOLD {
                d >= 2 && d <= e_phys_rng
            } else if d == 1 && on_recovery_terrain_sim(st, sim, ex, ey) && is_weak(sim, eu) {
                false
            } else {
                d <= e_mp + e_phys_rng && (d >= 2 || e_mp >= 1)
            }
        } else if e_cr == 1 && eu.mode == ai_mode::HOLD {
            let dx = tx.abs_diff(ex);
            let dy = ty.abs_diff(ey);
            dx <= 1 && dy <= 1 && (dx + dy) > 0
        } else {
            d <= e_mp + e_phys_rng
        };

        let mut best_dmg = if phys_hits {
            physical_damage(
                attack_power(eo, eu.morale, &st.items),
                my_def,
                eo.cls,
                o.cls,
                tdef_terr,
                o.hp,
                false,
            ) as i32
        } else {
            0
        };
        let mut used_tactic = false;

        // Also account for castable enemy offensive tactics (#0..#14)
        if eu.mp >= 4 && d <= e_mp + 3 {
            let clen = castable_tactics_into(eo, eu.mp, &st.learn, &mut cbuf);
            for &tid in &cbuf[..clen] {
                if tid > 14 {
                    continue;
                }
                let elem = tid / 5;
                if elem == 0 && WEATHER_TYPE[(sim.weather as usize).min(5)] == RAIN {
                    continue;
                }
                if !tactic_terrain_ok(elem, tdef_terr) {
                    continue;
                }
                let trng = (TACTIC_POWER[tid as usize] as usize).min(2) + 2;
                if d <= e_mp + trng {
                    let td = est_tactic_damage(eo, o, tid, tdef_terr, sim.weather, true);
                    if td > best_dmg {
                        best_dmg = td;
                        used_tactic = true;
                    }
                }
            }
        }

        if best_dmg > 0 {
            let is_wait_asleep = eu.mode == ai_mode::WAIT && ((awake_wait_mask >> es) & 1) == 0;
            if is_wait_asleep {
                wake_cnt = wake_cnt.saturating_add(1);
            }
            if e_cr == 0 && !used_tactic && ortho_len < ortho_threats.len() {
                ortho_threats[ortho_len] = (best_dmg, !is_wait_asleep, e_mp > my_mp);
                ortho_len += 1;
            } else {
                total_inc += best_dmg;
                atk_cnt = atk_cnt.saturating_add(1);
                if e_mp > my_mp {
                    fast_inc += best_dmg;
                }
                if !is_wait_asleep {
                    active_inc += best_dmg;
                }
            }
        }
    }

    if ortho_len > 0 {
        // Sort orthogonal melee threats descending by damage and sum only up to physically open orthogonal neighbors!
        ortho_threats[..ortho_len].sort_unstable_by(|a, b| b.0.cmp(&a.0));
        for &(dmg, is_act, is_fast) in ortho_threats[..ortho_len.min(ortho_cap)].iter() {
            total_inc += dmg;
            atk_cnt = atk_cnt.saturating_add(1);
            if is_fast {
                fast_inc += dmg;
            }
            if is_act {
                active_inc += dmg;
            }
        }
    }

    (total_inc, active_inc, wake_cnt, atk_cnt, fast_inc)
}

/// Computes exact closeout turn buffer needed to finish the battle cleanly before the turn limit.
pub fn compute_rec_shuttle_stop_buf(inp: &PlannerInput, sim: &SimState, ctx: &BattleCtx) -> i32 {
    let st = &inp.st;
    let alive_enemies = get_alive_enemies(sim);
    let foe_len = alive_enemies.len();
    let boss_alive = !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD;

    // If the map has a higher DATA kind=4 team-bonus exit objective (e.g. +50 all allies),
    // reserve exact BFS escape_map travel turns (+ guard-clearing pad if enemies sit near the exit) to claim it cleanly!
    if inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.escape_coords.is_empty() {
        let ours = get_alive_ours(st, sim);
        let exit_guards = alive_enemies
            .iter()
            .filter(|&&es| {
                let eu = &sim.units[es as usize];
                inp.escape_coords
                    .iter()
                    .any(|&(ex, ey)| manhattan(eu.x as usize, eu.y as usize, ex as usize, ey as usize) <= 8)
            })
            .count();
        let any_exit_open = inp.escape_coords.iter().any(|&(ex, ey)| sim.unit_at[ey as usize * st.width + ex as usize] == NONE);
        let base_guard_pad = (exit_guards as i32 * 2).min(5);
        let mut min_exit_t = 99i32;
        for &s in &ours {
            if ctx.can_trigger_exit(inp, s) {
                let u = &sim.units[s as usize];
                let d_bfs = ctx
                    .escape_map
                    .as_deref()
                    .map_or(0xffffu16, |em| em[u.y as usize * st.width + u.x as usize]);
                let d = if d_bfs < 0xffff {
                    d_bfs as i32
                } else {
                    inp.escape_coords
                        .iter()
                        .map(|&(ex, ey)| manhattan(u.x as usize, u.y as usize, ex as usize, ey as usize))
                        .min()
                        .unwrap_or(20) as i32
                };
                let mp = (move_points(sim.officer_of(s), &st.items) as i32).max(2);
                let guard_pad = if any_exit_open && d <= mp && exit_guards <= 1 {
                    1
                } else {
                    base_guard_pad
                };
                let t = (d + mp - 1) / mp + 3 + guard_pad;
                if t < min_exit_t {
                    min_exit_t = t;
                }
            }
        }
        if min_exit_t < 99 {
            return min_exit_t.clamp(4, 20);
        }
    }

    let mut min_duel_t = 99i32;
    for d in &inp.duels {
        let ends = d.ends_battle || (d.is_defect && (d.enemy_slot == ctx.boss_slot || foe_len <= 2));
        if ends
            && sim.units[d.ally_slot as usize].status == status::FIELD
            && sim.units[d.enemy_slot as usize].status == status::FIELD
        {
            let au = &sim.units[d.ally_slot as usize];
            let eu = &sim.units[d.enemy_slot as usize];
            let dist = manhattan(au.x as usize, au.y as usize, eu.x as usize, eu.y as usize) as i32;
            let ao = sim.officer_of(d.ally_slot);
            let mp = (move_points(ao, &st.items) as i32).max(2);
            let wounded_detour = if (ao.hp as i32) * 100 < (max_hp(ao).max(1) as i32) * 45 { 1 } else { 0 };
            let pad = if foe_len == 1 && dist <= mp && wounded_detour == 0 { 1 } else { 2 };
            let t = (dist + mp - 1) / mp + pad + wounded_detour;
            if t < min_duel_t {
                min_duel_t = t;
            }
        }
    }
    if min_duel_t < 99 && foe_len <= 2 {
        return min_duel_t.clamp(if foe_len == 1 { 2 } else { 4 }, 8);
    }
    if boss_alive {
        let bu = &sim.units[ctx.boss_slot as usize];
        let bx = bu.x as usize;
        let by = bu.y as usize;
        let ours = get_alive_ours(st, sim);
        let min_d = ours
            .iter()
            .map(|&s| manhattan(sim.units[s as usize].x as usize, sim.units[s as usize].y as usize, bx, by))
            .min()
            .unwrap_or(10) as i32;
        let travel = (min_d / 3).clamp(0, 7);
        let kill_t = if on_recovery_terrain_sim(st, sim, bx, by) { 6 } else { 4 };
        return (travel + kill_t + if foe_len > 2 { 2 } else { 0 }).clamp(4, 14);
    }
    ((foe_len as i32) * 2 + 3).clamp(4, 14)
}

/// Complete 3-stage closed-loop controller for 0-item recovery-terrain maps (`PlayoutMode::RecShuttleFarm`).
/// Stage 1: Recovery-anchored safe wave clear + 1-by-1 `WAIT` pulling + VIP/climber kill-funneling.
/// Stage 2: Full-clock high-yield EXP farming (`is_weak()` rec-tile luring, `#15..#35`, `#0/#5`, deterministic pokes, safe boss hits, counterattack tanking).
/// Stage 3: Guaranteed on-time closeout (sandbag final kill + instant duel or boss focus-fire).
pub fn generate_rec_shuttle_turn(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    rem_left: i32,
    allow_farm: bool,
) -> Vec<DirectAction> {
    let st = &inp.st;
    let alive_ours = get_alive_ours(st, sim);
    let alive_enemies = get_alive_enemies(sim);
    let mut actors: Vec<u8> = alive_ours
        .iter()
        .copied()
        .filter(|&s| {
            let u = &sim.units[s as usize];
            (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED | unit_flag::SCRIPTED)) == 0
        })
        .collect();
    if actors.is_empty() || alive_enemies.is_empty() {
        return Vec::new();
    }

    let sb = effective_sandbag_slot(inp, sim, ctx);
    let boss_alive = !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD;
    let stop_buf = compute_rec_shuttle_stop_buf(inp, sim, ctx);

    // Active ending duel (if any)
    let ending_duel: Option<(u8, u8)> = inp
        .duels
        .iter()
        .find(|d| {
            let ends = d.ends_battle
                || (d.is_defect && (d.enemy_slot == ctx.boss_slot || alive_enemies.len() <= 2));
            ends && sim.units[d.ally_slot as usize].status == status::FIELD
                && sim.units[d.enemy_slot as usize].status == status::FIELD
        })
        .map(|d| (d.ally_slot, d.enemy_slot));

    // If an ending-duel boss has woken up and is actively charging our squad (e.g. scripted wakeup on T14!),
    // take the instant-win duel cleanly instead of letting the charging boss wipe a wounded 0-item squad!
    // Exception: when an exit carries a higher DATA kind=4 team bonus (+50 all allies), don't throw away
    // the exit bonus early unless VIP is actually in mortal danger (< 42% HP).
    let exit_bonus_better = inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.escape_coords.is_empty();
    let vip_crit_now = ctx.leader_slot != NONE
        && sim.units[ctx.leader_slot as usize].status == status::FIELD
        && {
            let vo = sim.officer_of(ctx.leader_slot);
            (vo.hp as i32) * 100 < (max_hp(vo).max(1) as i32) * 42
        };
    let urgent_duel_closeout = ((!exit_bonus_better && !ctx.has_heal_tactic && !ctx.has_area_heal) || vip_crit_now)
        && ending_duel.map_or(false, |(da, de)| {
            let eu = &sim.units[de as usize];
            let du = &sim.units[da as usize];
            let is_coord_march = eu.mode == ai_mode::MOVE_TO
                && eu.target == NONE
                && !alive_ours.iter().any(|&s| {
                    manhattan(
                        sim.units[s as usize].x as usize,
                        sim.units[s as usize].y as usize,
                        eu.tx as usize,
                        eu.ty as usize,
                    ) <= 4
                });
            let charging = eu.mode != ai_mode::HOLD
                && eu.mode != ai_mode::WAIT
                && !is_coord_march
                && (eu.flags & unit_flag::CONFUSED) == 0;
            if !charging {
                return false;
            }
            let d_to_duelist = manhattan(du.x as usize, du.y as usize, eu.x as usize, eu.y as usize);
            let d_to_any = alive_ours
                .iter()
                .map(|&s| manhattan(sim.units[s as usize].x as usize, sim.units[s as usize].y as usize, eu.x as usize, eu.y as usize))
                .min()
                .unwrap_or(99);
            let any_hurt = alive_ours.iter().any(|&s| {
                let o = sim.officer_of(s);
                (o.hp as i32) * 100 < (max_hp(o).max(1) as i32) * 72
            });
            if ctx.total_team_hp_items == 0 || vip_crit_now {
                d_to_duelist <= 7 || (any_hurt && d_to_any <= 11)
            } else {
                // With healing items, only close out a charging duel boss once it actually threatens VIP or closes in faster than VIP can kite!
                let eo = sim.officer_of(de);
                let emp = move_points(eo, &st.items) as usize;
                let (d_to_vip, vmp, vhp_pct) = if ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
                    let vu = &sim.units[ctx.leader_slot as usize];
                    let vo = sim.officer_of(ctx.leader_slot);
                    (
                        manhattan(vu.x as usize, vu.y as usize, eu.x as usize, eu.y as usize),
                        move_points(vo, &st.items) as usize,
                        (vo.hp as i32 * 100) / (max_hp(vo).max(1) as i32),
                    )
                } else {
                    (99, 4, 100)
                };
                (d_to_vip <= emp + 3 && (emp > vmp || vhp_pct < 75)) || (d_to_duelist <= 5 && any_hurt)
            }
        });

    let closeout = !allow_farm || rem_left <= stop_buf || urgent_duel_closeout;

    // Count non-sandbag, non-boss enemies still alive
    let non_sb_foes: Vec<u8> = alive_enemies
        .iter()
        .copied()
        .filter(|&es| es != sb && !(boss_alive && es == ctx.boss_slot))
        .collect();
    let in_phase_b = !closeout && non_sb_foes.is_empty() && sb != NONE;

    // Non-ending instant-kill duels (e.g. 장비↔안량 on #4 거록): huge free kill in Phase A!
    let free_duels: Vec<(u8, u8)> = inp
        .duels
        .iter()
        .filter(|d| {
            !d.ends_battle
                && !d.is_defect
                && sim.units[d.ally_slot as usize].status == status::FIELD
                && sim.units[d.enemy_slot as usize].status == status::FIELD
        })
        .map(|d| (d.ally_slot, d.enemy_slot))
        .collect();

    // Boss sleep guard: keep away from boss_slot during Phase A (and when farming non-boss sb if boss is WAIT/mobile)
    let boss_guard: Option<(u8, usize, usize, usize, bool)> = if boss_alive && !closeout {
        let bu = &sim.units[ctx.boss_slot as usize];
        let bo = sim.officer_of(ctx.boss_slot);
        let is_hold = bu.mode == ai_mode::HOLD;
        let br = if is_hold {
            1usize
        } else if bu.mode == ai_mode::WAIT || (bu.mode == ai_mode::MOVE_TO && bu.target == NONE) {
            (move_points(bo, &st.items) as usize) + if CLASS_ATTACK_TYPE[bo.cls as usize] == 1 { 2 } else { 1 }
        } else {
            // Mobile boss: only guard if still far away (not already in melee with us)
            let min_d = actors
                .iter()
                .map(|&s| manhattan(sim.units[s as usize].x as usize, sim.units[s as usize].y as usize, bu.x as usize, bu.y as usize))
                .min()
                .unwrap_or(99);
            if min_d >= 7 {
                (move_points(bo, &st.items) as usize) + 1
            } else {
                0
            }
        };
        Some((ctx.boss_slot, bu.x as usize, bu.y as usize, br, is_hold))
    } else {
        None
    };

    // Squad centroid
    let (sq_x, sq_y) = {
        let sx: usize = actors.iter().map(|&s| sim.units[s as usize].x as usize).sum();
        let sy: usize = actors.iter().map(|&s| sim.units[s as usize].y as usize).sum();
        (sx / actors.len(), sy / actors.len())
    };

    // Safe recovery tiles (outside ambush triggers, outside WAIT-boss wake reach, and not held by >=2 combat foes in Phase A)
    let mut safe_rec_tiles: Vec<(usize, usize)> = ctx
        .all_rec_coords
        .iter()
        .copied()
        .filter(|&(rx, ry)| {
            let ridx = ry * st.width + rx;
            let occ = sim.unit_at[ridx];
            if occ != NONE && !side_of(occ) && sim.units[occ as usize].mode == ai_mode::HOLD {
                return false;
            }
            if ctx.ambush_cells.get(ridx).copied().unwrap_or(false) {
                return false;
            }
            if let Some((_, bx, by, br, is_hold)) = boss_guard {
                if !is_hold && br > 0 && manhattan(rx, ry, bx, by) <= br {
                    return false;
                }
            }
            if !in_phase_b && !closeout {
                let mut threats = 0u8;
                for &es in &alive_enemies {
                    let eu = &sim.units[es as usize];
                    if (eu.flags & unit_flag::CONFUSED) != 0 {
                        continue;
                    }
                    let eo = sim.officer_of(es);
                    if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17 {
                        continue;
                    }
                    let emp = if eu.mode == ai_mode::HOLD { 0 } else { move_points(eo, &st.items) as usize };
                    let erng = if CLASS_ATTACK_TYPE[eo.cls as usize] == 1 { 2 } else { 1 };
                    if manhattan(rx, ry, eu.x as usize, eu.y as usize) <= emp + erng {
                        threats += 1;
                        if threats >= 2 {
                            return false;
                        }
                    }
                }
            }
            true
        })
        .collect();
    if safe_rec_tiles.is_empty() && !ctx.all_rec_coords.is_empty() {
        safe_rec_tiles = ctx
            .all_rec_coords
            .iter()
            .copied()
            .filter(|&(rx, ry)| {
                let ridx = ry * st.width + rx;
                let occ = sim.unit_at[ridx];
                if occ != NONE && !side_of(occ) && sim.units[occ as usize].mode == ai_mode::HOLD {
                    return false;
                }
                if ctx.ambush_cells.get(ridx).copied().unwrap_or(false) {
                    return false;
                }
                if let Some((_, bx, by, br, is_hold)) = boss_guard {
                    if !is_hold && br > 0 && manhattan(rx, ry, bx, by) <= br {
                        return false;
                    }
                }
                true
            })
            .collect();
    }
    let rec_pool: &[(usize, usize)] = &safe_rec_tiles;
    let vip_near_rec = ctx.leader_slot != NONE
        && sim.units[ctx.leader_slot as usize].status == status::FIELD
        && {
            let vu = &sim.units[ctx.leader_slot as usize];
            let vmp = (move_points(sim.officer_of(ctx.leader_slot), &st.items) as usize).max(3);
            rec_pool
                .iter()
                .any(|&(rx, ry)| manhattan(vu.x as usize, vu.y as usize, rx, ry) <= vmp * 2)
        };
    let urgent_exit_closeout = exit_bonus_better
        && ((alive_ours.len() <= 2 && alive_enemies.len() >= 4)
            || (!ctx.has_area_heal
                && !ctx.has_heal_tactic
                && ctx.total_team_hp_items == 0
                && ctx.leader_slot != NONE
                && sim.units[ctx.leader_slot as usize].status == status::FIELD
                && {
                    let vo = sim.officer_of(ctx.leader_slot);
                    let vhp_pct = (vo.hp as i32 * 100) / (max_hp(vo).max(1) as i32);
                    ((rec_pool.is_empty() || !vip_near_rec) && vhp_pct < 55) || vhp_pct < 36
                }));
    let closeout = closeout || urgent_exit_closeout;
    let in_phase_b = in_phase_b && !closeout;

    // Build per-move-type BFS distance maps to rec tiles & primary goal (cheap, exact around rivers/mountains!)
    let mut rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    if !rec_pool.is_empty() {
        for &s in &actors {
            let mt = sim.move_type_of(&sim.units[s as usize]);
            if rec_maps[mt].is_none() {
                rec_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, rec_pool, mt, false, None));
            }
        }
    }

    // -------------------------------------------------------------------------
    // STAGE 3: CLOSEOUT (Guaranteed win before turn limit!)
    // -------------------------------------------------------------------------
    if closeout {
        let exit_blocked_by_boss = boss_alive
            && inp.escape_coords.len() == 1
            && {
                let bu = &sim.units[ctx.boss_slot as usize];
                inp.escape_coords[0] == (bu.x, bu.y)
            };
        let prefer_exit_closeout = inp.exit_bonus_exp > inp.combat_bonus_exp
            && !inp.escape_coords.is_empty()
            && !exit_blocked_by_boss;
        let mut goal_cells: Vec<(usize, usize)> = Vec::new();
        if prefer_exit_closeout {
            for &(ex, ey) in &inp.escape_coords {
                goal_cells.push((ex as usize, ey as usize));
            }
        } else if boss_alive {
            let bu = &sim.units[ctx.boss_slot as usize];
            goal_cells.push((bu.x as usize, bu.y as usize));
        } else {
            for &es in &alive_enemies {
                let eu = &sim.units[es as usize];
                goal_cells.push((eu.x as usize, eu.y as usize));
            }
        }
        let mut goal_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
        for &s in &actors {
            let mt = sim.move_type_of(&sim.units[s as usize]);
            if goal_maps[mt].is_none() && !goal_cells.is_empty() {
                let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goal_cells, mt, false, None);
                let u = &sim.units[s as usize];
                if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                    m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &goal_cells, mt, true, None);
                }
                goal_maps[mt] = Some(m);
            }
        }
        // Order: non-duelists FIRST (so they scoop final sandbag kill EXP before the duelist ends the battle!), duelist LAST!
        let duel_ally = ending_duel.map(|(a, _)| a);
        actors.sort_by_key(|&s| {
            let is_duelist = if Some(s) == duel_ally { 1u8 } else { 0u8 };
            let vip = if ctx.is_vip(s) { 0u8 } else { 1u8 };
            (is_duelist, vip, sim.officer_of(s).level, s)
        });
        return run_closeout_turn(
            inp,
            sim,
            ctx,
            &actors,
            &alive_enemies,
            &goal_maps,
            ending_duel,
            rem_left,
        );
    }

    // -------------------------------------------------------------------------
    // STAGE 2: PHASE B — HIGH-YIELD FULL-CLOCK ZERO-ITEM FARM ENGINE
    // -------------------------------------------------------------------------
    if in_phase_b {
        return run_phase_b_farm(
            inp,
            sim,
            ctx,
            &mut actors,
            &alive_enemies,
            sb,
            boss_guard,
            ending_duel,
            rec_pool,
            &rec_maps,
            rem_left,
            stop_buf,
        );
    }

    // -------------------------------------------------------------------------
    // STAGE 1: PHASE A — RECOVERY-ANCHORED WAVE CLEAR & KILL-FUNNELING
    // -------------------------------------------------------------------------
    // Exact MAIN.EXE ai_mode::WAIT semantics: a WAIT enemy stays mode=WAIT even while actively chasing us!
    // Mark any WAIT enemy that is already damaged OR has an ally within its attack reach right now as ENGAGED (`awake_wait_mask`).
    let mut awake_wait_mask: u32 = 0;
    for &es in &alive_enemies {
        let eu = &sim.units[es as usize];
        if eu.mode != ai_mode::WAIT || (eu.flags & unit_flag::CONFUSED) != 0 {
            continue;
        }
        let eo = sim.officer_of(es);
        let e_mp = move_points(eo, &st.items) as usize;
        let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
        let e_rng = if e_at == 1 || e_at == 4 { 2usize } else { 1usize };
        let damaged = eo.hp < max_hp(eo);
        let in_reach = alive_ours.iter().any(|&os| {
            let ou = &sim.units[os as usize];
            manhattan(ou.x as usize, ou.y as usize, eu.x as usize, eu.y as usize) <= e_mp + e_rng
        });
        if damaged || in_reach {
            awake_wait_mask |= 1u32 << es;
        }
    }

    // Pick best recovery anchor near our squad & active/engaged enemies
    let active_foes: Vec<u8> = alive_enemies
        .iter()
        .copied()
        .filter(|&es| {
            if should_protect_sandbag_now_masked(inp, sim, ctx, es, sb, 0, awake_wait_mask) {
                return false;
            }
            let eu = &sim.units[es as usize];
            eu.mode == ai_mode::MOVE_TO
                || eu.mode == ai_mode::ATTACK_NEAREST
                || ((awake_wait_mask >> es) & 1) != 0
        })
        .collect();

    // Choose single focus target among non-protected enemies
    let killable_foes: Vec<u8> = alive_enemies
        .iter()
        .copied()
        .filter(|&es| !should_protect_sandbag_now_masked(inp, sim, ctx, es, sb, 0, awake_wait_mask))
        .collect();
    let focus_pool: &[u8] = if !active_foes.is_empty() {
        &active_foes
    } else if !killable_foes.is_empty() {
        &killable_foes
    } else {
        &alive_enemies
    };

    let focus_foe = focus_pool
        .iter()
        .copied()
        .max_by_key(|&es| {
            let eu = &sim.units[es as usize];
            let eo = sim.officer_of(es);
            let mhp = max_hp(eo).max(1) as i32;
            let hp_pct = (eo.hp as i32 * 100) / mhp;
            let d_sq = manhattan(eu.x as usize, eu.y as usize, sq_x, sq_y) as i32;
            let active_b = if eu.mode == ai_mode::MOVE_TO
                || eu.mode == ai_mode::ATTACK_NEAREST
                || ((awake_wait_mask >> es) & 1) != 0
            {
                1_500
            } else {
                0
            };
            let threat_b = if CLASS_ATTACK_TYPE[eo.cls as usize] == 1 { 250 } else { 0 };
            active_b + (100 - hp_pct) * 28 + threat_b - d_sq * 140 - (eo.hp as i32 / 8)
        })
        .unwrap_or(alive_enemies[0]);

    let fu = &sim.units[focus_foe as usize];
    let fo = sim.officer_of(focus_foe);
    let focus_xy = (fu.x as usize, fu.y as usize);

    // Distance map to focus target
    let mut focus_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    for &s in &actors {
        let mt = sim.move_type_of(&sim.units[s as usize]);
        if focus_maps[mt].is_none() {
            let mut m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &[focus_xy], mt, false, None);
            let u = &sim.units[s as usize];
            if m[u.y as usize * st.width + u.x as usize] == 0xffff {
                m = distance_map_to_with_overrides(st, &sim.terrain_overrides, &[focus_xy], mt, true, None);
            }
            focus_maps[mt] = Some(m);
        }
    }

    // Pick primary kill-funnel carry by highest exp_weights (respects early hyper-carry snowball & VIP!)
    let vip_slot = if ctx.leader_slot != NONE && actors.contains(&ctx.leader_slot) {
        Some(ctx.leader_slot)
    } else {
        None
    };
    let vip_under_lv = vip_slot.map_or(false, |vs| sim.officer_of(vs).level < 18);
    let funnel_slot: Option<u8> = actors
        .iter()
        .copied()
        .filter(|&s| {
            let oo = sim.officer_of(s);
            oo.level < 99 && CLASS_RANGE[oo.cls as usize] != NONE && oo.cls != CLASS_BAND && oo.cls != CLASS_SUPPLY
        })
        .max_by(|&a, &b| {
            let wa = inp.exp_weights[a as usize];
            let wb = inp.exp_weights[b as usize];
            wa.total_cmp(&wb).then_with(|| b.cmp(&a))
        });
    let funnel_active = funnel_slot.map_or(false, |fs| inp.exp_weights[fs as usize] >= 2.2 || (ctx.is_vip(fs) && sim.officer_of(fs).level < 18));
    let funnel_can_finish_focus = if let Some(fs) = funnel_slot {
        let fu_a = &sim.units[fs as usize];
        let fo_a = sim.officer_of(fs);
        let f_dmg = physical_damage(
            attack_power(fo_a, fu_a.morale, &st.items),
            defence_power(fo, fu.morale, &st.items),
            fo_a.cls,
            fo.cls,
            sim.terrain_at(st, focus_xy.0, focus_xy.1),
            fo.hp,
            false,
        );
        let f_dist = manhattan(fu_a.x as usize, fu_a.y as usize, focus_xy.0, focus_xy.1);
        let f_reach = (move_points(fo_a, &st.items) as usize) + 1;
        f_dmg >= fo.hp && f_dist <= f_reach + 1
    } else {
        false
    };

    // Detect if ANY ally is wounded and needs a recovery-tile bed right now
    let any_wounded_ally = actors.iter().any(|&s| {
        let o = sim.officer_of(s);
        let mh = max_hp(o).max(1) as f32;
        let hr = (o.hp as f32) / mh;
        (ctx.is_vip(s) && hr < 0.72) || (!ctx.is_vip(s) && hr < 0.65)
    });

    // Order actors cleanly:
    // 0) Healthy units currently sitting ON a recovery tile vacate FIRST when a wounded ally needs the bed!
    // 1) Wounded units shuttle onto open recovery tiles immediately
    // 2) If primary funnel carry can ALREADY finish focus_foe cleanly -> carry goes first!
    // 3) Otherwise lower-weight allies go BEFORE primary funnel carry to soften enemies into 1-shot range!
    actors.sort_by_key(|&s| {
        let u = &sim.units[s as usize];
        let o = sim.officer_of(s);
        let mh = max_hp(o).max(1) as f32;
        let hp_r = (o.hp as f32) / mh;
        let is_v = ctx.is_vip(s);
        let is_funnel = funnel_slot == Some(s);
        let on_rec_now = on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize);
        let vacate_first = if any_wounded_ally && on_rec_now && hp_r >= 0.85 { 0u8 } else { 1u8 };
        let wounded = if (is_v && hp_r < 0.66) || (!is_v && hp_r < 0.58) { 0u8 } else { 1u8 };
        let atk = attack_power(o, u.morale, &st.items);
        let role_ord = if is_funnel && funnel_active {
            if funnel_can_finish_focus { 0u8 } else { 2u8 }
        } else {
            1u8
        };
        (vacate_first, wounded, role_ord, -(atk), s)
    });

    // Anchor recovery tile closest to frontline/squad
    let anchor_rec: Option<(usize, usize)> = rec_pool
        .iter()
        .copied()
        .min_by_key(|&(rx, ry)| {
            manhattan(rx, ry, sq_x, sq_y) * 2 + manhattan(rx, ry, focus_xy.0, focus_xy.1)
        });

    let mut cur_sim = sim.clone();
    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut range_buf = [NONE; 28];
    let mut raw_actions: Vec<DirectAction> = Vec::with_capacity(actors.len());
    let mut reserved_cells: Vec<(usize, usize)> = Vec::with_capacity(actors.len());
    let mut foe_rem_hp: [i32; UNIT_SLOTS] = [0; UNIT_SLOTS];
    for &es in &alive_enemies {
        foe_rem_hp[es as usize] = sim.officer_of(es).hp as i32;
    }
    let mut dead_mask: u32 = 0;
    let mut puller_assigned = false;
    let active_near_sq = active_foes.iter().any(|&es| {
        let eu = &sim.units[es as usize];
        manhattan(eu.x as usize, eu.y as usize, sq_x, sq_y) <= 8
    });

    for (ai_idx, &slot) in actors.iter().enumerate() {
        let u = &cur_sim.units[slot as usize];
        let o = cur_sim.officer_of(slot);
        let mh = max_hp(o).max(1) as i32;
        let hp_r = (o.hp as f32) / (mh as f32);
        let vip = ctx.is_vip(slot);
        let mt = cur_sim.move_type_of(u);
        let atk = attack_power(o, u.morale, &st.items);
        let atk_range = CLASS_RANGE[o.cls as usize];
        let my_at = CLASS_ATTACK_TYPE[o.cls as usize];
        let my_can_be_countered = my_at == 0 || my_at == 2 || my_at == 5;
        let is_wounded = (vip && hp_r < 0.66) || (!vip && hp_r < 0.58);
        let margin = if vip { 85 } else { 45 };
        // Check if another ally AFTER us is still wounded and needs a recovery tile
        let other_needs_rec = actors[ai_idx + 1..].iter().any(|&os| {
            let oo = cur_sim.officer_of(os);
            let omh = max_hp(oo).max(1) as f32;
            let ohr = (oo.hp as f32) / omh;
            (ctx.is_vip(os) && ohr < 0.72) || (!ctx.is_vip(os) && ohr < 0.65)
        });

        let mut castable = [0u8; TACTIC_COUNT];
        let castable_len = castable_tactics_into(o, u.mp, &st.learn, &mut castable);
        let tiles = reachable_tiles(st, &cur_sim, slot, &mut grid_buf);
        if tiles.is_empty() {
            continue;
        }

        // Check if primary funnel carry (acting later in this turn) can finish an enemy if we leave it low
        let funnel_later = funnel_active
            && funnel_slot != Some(slot)
            && funnel_slot.map_or(false, |fs| actors[ai_idx + 1..].contains(&fs));

        let mut best_act: Option<DirectAction> = None;
        let mut best_sc = f32::NEG_INFINITY;
        let mut fallback_act: Option<DirectAction> = None;
        let mut fallback_sc = f32::NEG_INFINITY;

        let can_exit_here = !inp.escape_coords.is_empty() && ctx.can_trigger_exit(inp, slot);
        let has_safe_wait_tile = tiles.iter().any(|&(tx, ty)| {
            if reserved_cells.contains(&(tx, ty)) {
                return false;
            }
            if can_exit_here
                && ctx.escape_cells.get(ty * st.width + tx).copied().unwrap_or(false)
                && tiles.len() > 1
            {
                return false;
            }
            if let Some((da, de)) = ending_duel {
                if da == slot
                    && manhattan(tx, ty, cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize) == 1
                {
                    return false;
                }
            }
            let idx = ty * st.width + tx;
            if ctx.ambush_cells.get(idx).copied().unwrap_or(false) {
                return false;
            }
            let (t_inc, _, _, a_cnt, _) =
                tile_threat(st, &cur_sim, &alive_enemies, dead_mask, awake_wait_mask, slot, tx, ty);
            let is_r = on_recovery_terrain_sim(st, &cur_sim, tx, ty);
            t_inc == 0
                || (is_r
                    && t_inc < 185
                    && (!vip || (a_cnt <= 1 && (o.hp as i32) - t_inc >= margin.max((mh * 30) / 100)))
                    && (o.hp as i32) > t_inc + margin)
        });
        for &(tx, ty) in &tiles {
            if reserved_cells.contains(&(tx, ty)) {
                continue;
            }
            if can_exit_here
                && ctx.escape_cells.get(ty * st.width + tx).copied().unwrap_or(false)
                && tiles.len() > 1
            {
                continue;
            }
            // Never trigger an ending duel prematurely in Phase A!
            if let Some((da, de)) = ending_duel {
                if da == slot
                    && manhattan(tx, ty, cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize) == 1
                {
                    continue;
                }
            }
            // Respect boss_guard radius in Phase A
            let in_boss_guard = boss_guard.map_or(false, |(_, bx, by, br, _)| {
                br > 0 && manhattan(tx, ty, bx, by) <= br
            });
            let idx = ty * st.width + tx;
            let in_ambush = ctx.ambush_cells.get(idx).copied().unwrap_or(false);
            let is_rec = on_recovery_terrain_sim(st, &cur_sim, tx, ty);
            let tdef = terrain_defence(cur_sim.terrain_idx(st, idx)) as f32;
            let (total_inc, active_inc, wake_cnt, atk_cnt, fast_inc) =
                tile_threat(st, &cur_sim, &alive_enemies, dead_mask, awake_wait_mask, slot, tx, ty);
            let min_foe_d = alive_enemies
                .iter()
                .filter(|&&es| ((dead_mask >> es) & 1) == 0)
                .map(|&es| manhattan(tx, ty, cur_sim.units[es as usize].x as usize, cur_sim.units[es as usize].y as usize))
                .min()
                .unwrap_or(10) as f32;

            let rec_d = rec_maps[mt]
                .as_deref()
                .map_or(0u16, |rm| rm[idx])
                .min(60) as f32;
            let foc_d = focus_maps[mt]
                .as_deref()
                .map_or(manhattan(tx, ty, focus_xy.0, focus_xy.1) as u16, |fm| fm[idx])
                .min(60) as f32;

            // Avoid retreating onto or lingering near imminent enemy turn-reinforcement spawn tiles (generalized from inp.turn_reinforcements!)
            let cur_turn = (inp.turn_limit as i32 - rem_left + 1).max(0);
            let min_imminent_spawn_d = inp
                .turn_reinforcements
                .iter()
                .filter(|r| r.spawn_count > 0 && (r.turn as i32) >= cur_turn && (r.turn as i32) <= cur_turn + 3)
                .flat_map(|r| r.spawn_coords.iter())
                .map(|&(sx, sy)| manhattan(tx, ty, sx as usize, sy as usize))
                .min()
                .unwrap_or(99);
            let spawn_repulse_pen = if min_imminent_spawn_d <= 7 {
                ((8 - min_imminent_spawn_d) as f32) * (if vip { 210.0 } else { 115.0 })
            } else {
                0.0
            };

            // Always track safest fallback: flee MAX distance from enemies + toward SAFE recovery tiles (never into dead-end corners!)
            let rec_heals_net = is_rec
                && total_inc < 185
                && (!vip || (atk_cnt <= 1 && (o.hp as i32) - total_inc >= margin.max((mh * 30) / 100)))
                && (o.hp as i32) > total_inc + margin;
            let on_edge_fb = tx == 0 || ty == 0 || tx + 1 >= st.width || ty + 1 >= st.height;
            let fb = -(total_inc as f32) * 10.0
                - (if vip && !rec_heals_net { (fast_inc as f32) * 8.0 } else { 0.0 })
                + min_foe_d * 260.0
                + (if rec_heals_net { 850.0 } else { -rec_d * 100.0 })
                - (if vip && on_edge_fb && !rec_heals_net { 1_200.0 } else { 0.0 })
                - spawn_repulse_pen * 1.4
                + tdef * 4.0
                - (if in_boss_guard { 800.0 } else { 0.0 });
            if fb > fallback_sc {
                fallback_sc = fb;
                fallback_act = Some(DirectAction {
                    slot,
                    dest_x: tx as u8,
                    dest_y: ty as u8,
                    kind: DirectKind::Wait,
                    id: 0,
                    target: NONE,
                });
            }

            // Only hard-skip boss_guard if it's a HOLD boss's direct adjacency OR focus_foe is outside boss_guard;
            // when non-bosses/rec tiles sit inside a WAIT boss's radius (e.g. #3 신도), let tile_threat + soft penalty handle it!
            let focus_in_boss_guard = boss_guard.map_or(false, |(_, bx, by, br, is_hold)| {
                !is_hold && br > 0 && manhattan(focus_xy.0, focus_xy.1, bx, by) <= br + 1
            });
            let boss_guard_pen = if in_boss_guard {
                if !focus_in_boss_guard && !safe_rec_tiles.is_empty() {
                    continue;
                }
                -1_400.0
            } else {
                0.0
            };

            // Non-ending instant-kill duel (e.g. 장비 ↔ 안량 on #4 거록): free 1-shot!
            let triggers_free_duel = free_duels.iter().any(|&(da, de)| {
                da == slot
                    && ((dead_mask >> de) & 1) == 0
                    && manhattan(tx, ty, cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize) == 1
            });

            // 2-turn safe-exchange HP floor + un-outrunnable faster-enemy pursuit guard (e.g. mp=6 Cavalry vs mp=4 VIP!)
            // CRITICAL: when `atk_cnt == 0` (`total_inc == 0`), this tile takes ZERO damage — NEVER reject it!
            let fast_pursuit_pad = if vip && !rec_heals_net { fast_inc } else { 0 };
            let wait_post_hp = (o.hp as i32) - total_inc - fast_pursuit_pad;
            let wait_floor = if total_inc == 0 || atk_cnt == 0 {
                0
            } else if rec_heals_net {
                margin
            } else if atk_cnt >= 2 {
                let pct = if vip {
                    44
                } else if active_near_sq && rec_pool.is_empty() && wake_cnt == 0 {
                    20
                } else {
                    34
                };
                margin.max((mh * pct) / 100)
            } else {
                margin.max((mh * if vip { 36 } else { 20 }) / 100)
            };
            let survive_wait = wait_post_hp >= wait_floor;

            // Option 1: Positioning / Recovery Shuttle / Controlled 1-by-1 Pull
            if survive_wait {
                let bed_vacate_pen = if is_rec && hp_r >= 0.85 && other_needs_rec { -2_800.0 } else { 0.0 };
                let vip_pace_pen = if !vip && vip_under_lv && !active_near_sq && rem_left >= 14 {
                    vip_slot.map_or(0.0, |vs| {
                        let vu = &cur_sim.units[vs as usize];
                        let dv = manhattan(tx, ty, vu.x as usize, vu.y as usize);
                        if dv > 6 { ((dv - 6) as f32) * 55.0 } else { 0.0 }
                    })
                } else {
                    0.0
                };
                let on_edge = tx == 0 || ty == 0 || tx + 1 >= st.width || ty + 1 >= st.height;
                let corner_pen = if vip && on_edge && !rec_heals_net { -900.0 } else { 0.0 };
                let mut wsc = if is_wounded {
                    let sq_d = manhattan(tx, ty, sq_x, sq_y) as f32;
                    4_500.0
                        + (if rec_heals_net {
                            2_800.0
                        } else if rec_pool.is_empty() {
                            (if total_inc == 0 { 2_400.0 } else { 0.0 }) + min_foe_d * 180.0 - sq_d * 120.0 + corner_pen
                        } else if total_inc == 0 {
                            2_100.0 - rec_d * 240.0 + corner_pen
                        } else {
                            -rec_d * 200.0 + corner_pen
                        })
                        - (total_inc as f32) * 14.0
                        + min_foe_d * 55.0
                        + tdef * 10.0
                } else if !active_near_sq
                    && !(any_wounded_ally && (!rec_pool.is_empty() || ctx.has_heal_tactic || ctx.has_area_heal))
                    && !vip
                    && !puller_assigned
                    && wake_cnt >= 1
                    && wake_cnt <= 2
                    && atk_cnt <= 2
                    && total_inc <= (o.hp as i32 * if wake_cnt == 1 { 48 } else { 58 }) / 100
                {
                    // Controlled WAIT pull: prefer 1-by-1 pull, fall back to 2-unit cluster when enemies overlap!
                    3_800.0
                        + (if wake_cnt == 1 { 1_200.0 } else { 0.0 })
                        + (if rec_heals_net && !other_needs_rec { 700.0 } else { -rec_d * 45.0 })
                        - foc_d * 130.0
                        + tdef * 18.0
                        - (total_inc as f32) * 1.8
                } else {
                    let wait_for_heal = any_wounded_ally && (!rec_pool.is_empty() || ctx.has_heal_tactic || ctx.has_area_heal);
                    let my_mp_u = move_points(o, &st.items) as usize;
                    let vip_fast_wait_pen = if vip && !rec_heals_net {
                        let too_close_fast_wait = alive_enemies.iter().any(|&es| {
                            if ((dead_mask >> es) & 1) != 0 {
                                return false;
                            }
                            let eu = &cur_sim.units[es as usize];
                            let eo = cur_sim.officer_of(es);
                            if eu.mode != ai_mode::WAIT || (eu.flags & unit_flag::CONFUSED) != 0 {
                                return false;
                            }
                            let emp = move_points(eo, &st.items) as usize;
                            emp > my_mp_u
                                && manhattan(tx, ty, eu.x as usize, eu.y as usize) <= emp + 4
                                && (eo.hp as i32) * 100 > (max_hp(eo).max(1) as i32) * 55
                        });
                        if too_close_fast_wait { 2_200.0 } else { 0.0 }
                    } else {
                        0.0
                    };
                    let mut ws = 1_600.0
                        + tdef * 12.0
                        - (total_inc as f32) * (if vip { 4.2 } else { 2.4 })
                        - (if vip && !rec_heals_net { (fast_inc as f32) * 3.8 } else { 0.0 })
                        - vip_fast_wait_pen;
                    if rec_heals_net {
                        ws += if hp_r < 0.88 {
                            1_650.0
                        } else if hp_r < 0.96 && !other_needs_rec {
                            120.0
                        } else {
                            0.0
                        };
                    }
                    if active_near_sq && wake_cnt > 0 {
                        ws -= (wake_cnt as f32) * 1_100.0; // Don't wake extra WAIT enemies while fighting active wave!
                    }
                    if !active_near_sq && wait_for_heal && wake_cnt > 0 {
                        ws -= (wake_cnt as f32) * 1_800.0; // Heal wounded allies BEFORE pulling the next WAIT wave!
                    }
                    if !active_near_sq && wake_cnt >= 2 {
                        ws -= (wake_cnt as f32) * 1_400.0; // Never wake 2+ WAIT enemies at once!
                    }
                    if let Some((arx, ary)) = anchor_rec {
                        let d_anc = manhattan(tx, ty, arx, ary) as f32;
                        if active_near_sq && !vip {
                            // Healthy bruisers MUST intercept active/engaged enemies immediately!
                            ws -= foc_d * 195.0 + d_anc * 15.0;
                        } else if vip && hp_r < 0.82 {
                            // Slightly bruised VIP stays on the recovery-village side of the fight instead of getting cut off!
                            ws -= rec_d * 140.0 + d_anc * 60.0;
                        } else if wait_for_heal || vip_fast_wait_pen > 0.0 {
                            ws -= d_anc * 95.0 + foc_d * 60.0;
                        } else {
                            ws -= foc_d * 195.0 + d_anc * 18.0;
                        }
                    } else {
                        ws -= foc_d * 195.0;
                    }
                    if vip && atk_cnt >= 1 && !rec_heals_net {
                        ws -= if atk_cnt >= 2 { 1_600.0 } else { 420.0 };
                    }
                    ws - vip_pace_pen
                } + bed_vacate_pen + boss_guard_pen - spawn_repulse_pen;
                if triggers_free_duel {
                    wsc += 9_500.0;
                }
                if ctx.total_team_hp_items > 0
                    && !in_ambush
                    && wake_cnt == 0
                    && total_inc <= (o.hp as i32 * 25) / 100
                    && inp.treasures.iter().any(|tr| {
                        !tr.is_switch
                            && tr.x as usize == tx
                            && tr.y as usize == ty
                            && (tr.who_officer == 0xffff || tr.who_officer == u.officer)
                    })
                {
                    wsc += 2_600.0;
                }
                if in_ambush {
                    wsc -= 2_400.0;
                }
                if wsc > best_sc {
                    best_sc = wsc;
                    best_act = Some(DirectAction {
                        slot,
                        dest_x: tx as u8,
                        dest_y: ty as u8,
                        kind: DirectKind::Wait,
                        id: 0,
                        target: NONE,
                    });
                }
            }

            if triggers_free_duel {
                continue;
            }

            // Option 2: Support / Debuff / Offensive Tactics (#0..#35)
            for ci in 0..castable_len {
                let tid = castable[ci];
                let p = TACTIC_POWER[tid as usize];
                if (21..=29).contains(&tid) {
                    let mut na = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, true, None, &mut range_buf);
                    // When moving to (tx, ty) != (u.x, u.y), cur_sim.unit_at does not yet have `slot` at (tx, ty);
                    // include self explicitly so units can move to safety and self-heal (#24..#26) or inspire (#21..#23)!
                    if na < range_buf.len() && !range_buf[..na].contains(&slot) {
                        range_buf[na] = slot;
                        na += 1;
                    }
                    let heal_est = if (24..=26).contains(&tid) {
                        ((p as i32) + 1) * 200
                    } else {
                        0
                    };
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let self_cast = aslot == slot;
                        let self_survives = if self_cast && heal_est > 0 {
                            let healed_hp = ((o.hp as i32) + heal_est).min(mh);
                            healed_hp - total_inc - (if vip && !rec_heals_net { fast_inc } else { 0 }) >= margin
                        } else {
                            survive_wait
                        };
                        if !self_survives {
                            continue;
                        }
                        let au = &cur_sim.units[aslot as usize];
                        let ao = cur_sim.officer_of(aslot);
                        let a_mhp = max_hp(ao).max(1);
                        let need = if tid <= 23 {
                            au.morale < 90 || (o.cls == CLASS_BAND && au.morale < 100 && u.mp >= TACTIC_MP[tid as usize].saturating_add(4))
                        } else if tid <= 26 {
                            ao.hp * 100 < a_mhp * 80 || (o.cls == CLASS_SUPPLY && ao.hp < a_mhp && u.mp >= TACTIC_MP[tid as usize].saturating_add(6))
                        } else {
                            (au.flags & unit_flag::CONFUSED) != 0
                        };
                        if need {
                            let urgency = if tid >= 24 && tid <= 26 {
                                ((a_mhp - ao.hp) as f32) * (if ctx.is_vip(aslot) { 14.0 } else { 8.0 })
                            } else {
                                1_800.0
                            };
                            let sc_t = 5_600.0
                                + urgency
                                + (if rec_heals_net && !other_needs_rec { 500.0 } else { 0.0 })
                                - (total_inc as f32) * 4.5;
                            if sc_t > best_sc {
                                best_sc = sc_t;
                                best_act = Some(DirectAction {
                                    slot,
                                    dest_x: tx as u8,
                                    dest_y: ty as u8,
                                    kind: DirectKind::Tactic,
                                    id: tid,
                                    target: aslot,
                                });
                            }
                        }
                    }
                } else if (15..=20).contains(&tid) && survive_wait && !is_wounded && wake_cnt <= 1 {
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        if ((dead_mask >> es) & 1) != 0 || (cur_sim.units[es as usize].flags & unit_flag::CONFUSED) != 0 {
                            continue;
                        }
                        let is_clean_zombie = cur_sim.units[es as usize].morale == 0
                            && (cur_sim.units[es as usize].flags & unit_flag::CONFUSED) == 0;
                        if tid >= 18
                            && !is_clean_zombie
                            && should_protect_sandbag_now_masked(inp, &cur_sim, ctx, es, sb, dead_mask, awake_wait_mask)
                            && cur_sim.units[es as usize].morale <= 28
                        {
                            continue;
                        }
                        let sc_t = 6_200.0
                            + (if es == focus_foe { 1_200.0 } else { 0.0 })
                            + (if tid <= 17 { 1_600.0 } else { 0.0 })
                            + (if is_rec && !other_needs_rec { 400.0 } else { 0.0 })
                            - (total_inc as f32) * 4.0;
                        if sc_t > best_sc {
                            best_sc = sc_t;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Tactic,
                                id: tid,
                                target: es,
                            });
                        }
                    }
                } else if tid <= 14 && survive_wait && wake_cnt <= 1 {
                    let elem = tid / 5;
                    if elem == 0 && WEATHER_TYPE[(cur_sim.weather as usize).min(5)] == RAIN {
                        continue;
                    }
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        if ((dead_mask >> es) & 1) != 0 {
                            continue;
                        }
                        let eu = &cur_sim.units[es as usize];
                        let eo = cur_sim.officer_of(es);
                        let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                        if !tactic_terrain_ok(elem, eterr) {
                            continue;
                        }
                        let prot = should_protect_sandbag_now_masked(inp, &cur_sim, ctx, es, sb, dead_mask, awake_wait_mask);
                        let prot_def = is_protected_defect_target(inp, &cur_sim, es, rem_left);
                        let est_d = est_tactic_damage(o, eo, tid, eterr, cur_sim.weather, false);
                        let max_d = est_tactic_damage(o, eo, tid, eterr, cur_sim.weather, true);
                        if (prot && foe_rem_hp[es as usize] <= max_d + 40)
                            || (prot_def && foe_rem_hp[es as usize] <= max_d + 240)
                        {
                            continue;
                        }
                        let kills = est_d >= foe_rem_hp[es as usize];
                        let exp_e = combat_exp(true, o.level, eo.level, kills, es) as f32;
                        let sc_t = 6_800.0
                            + (if kills { 3_600.0 } else { (est_d as f32) * 5.0 })
                            + (if es == focus_foe { 1_400.0 } else { 0.0 })
                            + exp_e * (if vip && vip_under_lv { 85.0 } else { 30.0 })
                            + (if is_rec && !other_needs_rec { 500.0 } else { 0.0 })
                            - (total_inc as f32) * (if vip { 4.5 } else { 2.5 });
                        if sc_t > best_sc {
                            best_sc = sc_t;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Tactic,
                                id: tid,
                                target: es,
                            });
                        }
                    }
                }
            }

            // Option 2B: Legal Healing Items (콩/보리/쌀/술) — emergency survival & remote-front sustain (NEVER waste on NPCs or safe units next to free villages!)
            {
                let scarce_rec_farm = ctx.total_team_hp_items <= 8 && !rec_pool.is_empty();
                let my_mp_f = (move_points(o, &st.items) as f32).max(2.0);
                let mut seen_hi = [false; 256];
                for idx_i in 0..8usize {
                    let id = o.items[idx_i];
                    if id == NONE || seen_hi[id as usize] {
                        continue;
                    }
                    let Some(spec) = healing_item_spec(id) else {
                        continue;
                    };
                    seen_hi[id as usize] = true;
                    if spec.area {
                        continue;
                    }
                    let mut na = units_in_range_into(st, &cur_sim, slot, spec.range_shape, tx, ty, true, None, &mut range_buf);
                    if na < range_buf.len() && !range_buf[..na].contains(&slot) {
                        range_buf[na] = slot;
                        na += 1;
                    }
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let self_use = aslot == slot;
                        let a_vip = ctx.is_vip(aslot);
                        if !self_use && !st.is_controllable(aslot) && !a_vip {
                            continue;
                        }
                        let au = &cur_sim.units[aslot as usize];
                        let ao = cur_sim.officer_of(aslot);
                        if !heal_useful(spec.kind, ao, au.morale, (au.flags & unit_flag::CONFUSED) != 0) {
                            continue;
                        }
                        let a_mhp = max_hp(ao).max(1) as i32;
                        let self_survives = if self_use && (spec.kind & 1) != 0 {
                            let healed_hp = ((o.hp as i32) + spec.base_hp as i32).min(mh);
                            healed_hp - total_inc - (if vip && !rec_heals_net { fast_inc } else { 0 }) >= margin
                        } else {
                            survive_wait
                        };
                        if !self_survives {
                            continue;
                        }
                        let need_hp = (spec.kind & 1) != 0
                            && if self_use {
                                let emergency_self = (!survive_wait && (!has_safe_wait_tile || total_inc >= (o.hp as i32) - margin))
                                    || (!has_safe_wait_tile
                                        && total_inc > 0
                                        && (o.hp as i32) - total_inc < (mh * (if vip { 44 } else { 36 })) / 100
                                        && !rec_heals_net);
                                let far_from_rec = rec_pool.is_empty() || rec_d > (my_mp_f * 2.4).max(10.0);
                                emergency_self
                                    || (far_from_rec
                                        && !rec_heals_net
                                        && (total_inc > 0 || rec_pool.is_empty())
                                        && (o.hp as i32) * 100 < mh * (if vip { 50 } else { 38 }))
                            } else {
                                let a_on_rec = on_recovery_terrain_sim(st, &cur_sim, au.x as usize, au.y as usize);
                                let (a_inc, _, _, _, _) = tile_threat(st, &cur_sim, &alive_enemies, dead_mask, awake_wait_mask, aslot, au.x as usize, au.y as usize);
                                let a_in_danger = a_inc > 0 && (ao.hp as i32) - a_inc < (a_mhp * (if a_vip { 52 } else { 42 })) / 100;
                                !a_on_rec && a_in_danger
                            };
                        let need_m = (spec.kind & 2) != 0 && ((au.flags & unit_flag::CONFUSED) != 0 || au.morale < 38);
                        if !need_hp && !need_m {
                            continue;
                        }
                        let missing = (a_mhp - ao.hp as i32).max(0) as f32;
                        let save_bonus = if self_use && !survive_wait && !has_safe_wait_tile { 4_200.0 } else { 0.0 };
                        let base_it = if scarce_rec_farm && !a_vip && has_safe_wait_tile {
                            4_800.0
                        } else {
                            6_200.0
                        };
                        let sc_it = base_it
                            + save_bonus
                            + (if need_hp { missing * (if a_vip { 13.5 } else { 7.5 }) } else { 1_600.0 })
                            + (if !self_use && inp.exp_weights[aslot as usize] > inp.exp_weights[slot as usize] * 1.15 { 750.0 } else { 0.0 })
                            - (total_inc as f32) * 3.8;
                        if sc_it > best_sc {
                            best_sc = sc_it;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Item,
                                id: idx_i as u8,
                                target: aslot,
                            });
                        }
                    }
                }
            }

            // Option 2C: Legal Offensive Tactic Books (초열서/소용돌이서/낙석서/화룡서) — zero-counter safe softening & EXP!
            if survive_wait && wake_cnt <= 1 {
                let mut seen_bk = [false; 256];
                for idx_i in 0..8usize {
                    let id = o.items[idx_i];
                    if !(0x22..=0x2a).contains(&id) || seen_bk[id as usize] {
                        continue;
                    }
                    seen_bk[id as usize] = true;
                    let elem = 2 - (id - 0x22) / 3;
                    let p = (id - 0x22) % 3;
                    if elem == 0 && WEATHER_TYPE[(cur_sim.weather as usize).min(5)] == RAIN {
                        continue;
                    }
                    let pseudo_tid = elem * 5 + p;
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        if ((dead_mask >> es) & 1) != 0 {
                            continue;
                        }
                        let eu = &cur_sim.units[es as usize];
                        let eo = cur_sim.officer_of(es);
                        let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                        if !tactic_terrain_ok(elem, eterr) {
                            continue;
                        }
                        let prot = should_protect_sandbag_now_masked(inp, &cur_sim, ctx, es, sb, dead_mask, awake_wait_mask);
                        let prot_def = is_protected_defect_target(inp, &cur_sim, es, rem_left);
                        let est_d = est_tactic_damage(o, eo, pseudo_tid, eterr, cur_sim.weather, false);
                        let max_d = est_tactic_damage(o, eo, pseudo_tid, eterr, cur_sim.weather, true);
                        if (prot && foe_rem_hp[es as usize] <= max_d + 45)
                            || (prot_def && foe_rem_hp[es as usize] <= max_d + 240)
                        {
                            continue;
                        }
                        let kills = est_d >= foe_rem_hp[es as usize];
                        let max_foe_lv = alive_enemies
                            .iter()
                            .filter(|&&e| ((dead_mask >> e) & 1) == 0)
                            .map(|&e| cur_sim.officer_of(e).level)
                            .max()
                            .unwrap_or(eo.level);
                        if !kills && max_foe_lv >= o.level.saturating_add(3) && eo.level.saturating_add(2) <= max_foe_lv {
                            continue;
                        }
                        let exp_e = combat_exp(true, o.level, eo.level, kills, es) as f32;
                        let my_ew = inp.exp_weights[slot as usize].clamp(0.4, 5.0);
                        let sc_bk = 7_000.0
                            + (if kills { 3_400.0 } else { (est_d as f32) * 5.0 })
                            + (if es == focus_foe { 1_300.0 } else { 0.0 })
                            + exp_e * (if vip && vip_under_lv { 90.0 } else { 32.0 * my_ew })
                            + (if is_rec && !other_needs_rec { 450.0 } else { 0.0 })
                            - (total_inc as f32) * (if vip { 4.5 } else { 2.5 });
                        if sc_bk > best_sc {
                            best_sc = sc_bk;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Item,
                                id: idx_i as u8,
                                target: es,
                            });
                        }
                    }
                }
            }

            // Option 3: Exact Deterministic Physical Attack (focus-fire + VIP kill-funnel + 2-turn safe-exchange!)
            if atk_range != NONE && o.cls != CLASS_BAND && o.cls != CLASS_SUPPLY {
                let nf = units_in_range_into(st, &cur_sim, slot, atk_range, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    if ((dead_mask >> es) & 1) != 0 {
                        continue;
                    }
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let rem_h = foe_rem_hp[es as usize];
                    let dmg = physical_damage(
                        atk,
                        defence_power(eo, eu.morale, &st.items),
                        o.cls,
                        eo.cls,
                        cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                        rem_h.max(1) as u16,
                        false,
                    ) as i32;
                    let prot = should_protect_sandbag_now_masked(inp, &cur_sim, ctx, es, sb, dead_mask, awake_wait_mask);
                    let kills = dmg >= rem_h;
                    if is_protected_defect_target(inp, &cur_sim, es, rem_left)
                        && (kills || (dmg * 3 / 2) >= rem_h || rem_h - dmg < 240)
                    {
                        continue;
                    }
                    if prot {
                        let m_loss = morale_loss(1, dmg as u16, rem_h.max(1) as u16, eo.level, eu.morale);
                        if kills || rem_h - dmg < 45 || eu.morale <= m_loss + 6 {
                            continue;
                        }
                    }
                    // If this attack kills `es`, `es` deals ZERO counterattack AND ZERO enemy-phase damage!
                    let post_dead_mask = if kills { dead_mask | (1u32 << es) } else { dead_mask };
                    let (post_inc, _, post_wake, post_atk_cnt, post_fast_inc) = if kills {
                        tile_threat(st, &cur_sim, &alive_enemies, post_dead_mask, awake_wait_mask, slot, tx, ty)
                    } else {
                        (total_inc, active_inc, wake_cnt, atk_cnt, fast_inc)
                    };
                    // NEVER dive into 2+ sleeping WAIT enemies at once with a non-winning attack!
                    if post_wake >= 2 {
                        continue;
                    }
                    let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
                    let e_zero_cnt = e_at != 0 || eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17;
                    let counter_dmg = if kills || !my_can_be_countered || e_zero_cnt || (eu.flags & unit_flag::CONFUSED) != 0 {
                        0
                    } else {
                        physical_damage(
                            attack_power(eo, eu.morale, &st.items),
                            defence_power(o, u.morale, &st.items),
                            eo.cls,
                            o.cls,
                            cur_sim.terrain_idx(st, idx),
                            o.hp,
                            true,
                        ) as i32
                    };
                    // Hard 2-turn safe-exchange gate + un-outrunnable faster-enemy pursuit guard!
                    let post_rec_net = is_rec
                        && post_inc < 185
                        && (!vip || (post_atk_cnt <= 1 && (o.hp as i32) - (counter_dmg + post_inc) >= margin.max((mh * 34) / 100)))
                        && (o.hp as i32) > counter_dmg + post_inc + margin;
                    let post_hp = (o.hp as i32)
                        - (counter_dmg + post_inc)
                        - (if vip && !post_rec_net { post_fast_inc } else { 0 });
                    let vip_no_heal = vip
                        && (rec_pool.is_empty() || (exit_bonus_better && !vip_near_rec))
                        && !ctx.has_heal_tactic
                        && !ctx.has_area_heal
                        && (counter_dmg + post_inc) > 0;
                    let atk_floor = if vip_no_heal {
                        margin.max((mh * 74) / 100)
                    } else if post_rec_net {
                        if vip { margin.max((mh * 34) / 100) } else { margin }
                    } else if post_atk_cnt >= 2 {
                        let pct = if vip {
                            if !kills { 58 } else { 44 }
                        } else if !active_near_sq || post_wake > 0 {
                            if kills { 42 } else { 54 }
                        } else if rec_pool.is_empty() {
                            if kills { 14 } else { 22 }
                        } else if kills {
                            24
                        } else {
                            36
                        };
                        margin.max((mh * pct) / 100)
                    } else if post_atk_cnt == 1 {
                        margin.max((mh * if vip { 44 } else { 24 }) / 100)
                    } else {
                        margin
                    };
                    if post_hp < atk_floor {
                        continue;
                    }
                    if is_wounded && !post_rec_net && !(kills && post_hp >= margin.max((mh * if vip { 34 } else { 24 }) / 100)) {
                        continue;
                    }
                    if active_near_sq
                        && !kills
                        && (post_wake > 0
                            || (eu.mode == ai_mode::WAIT && ((awake_wait_mask >> es) & 1) == 0))
                    {
                        continue;
                    }

                    let exp_e = combat_exp(true, o.level, eo.level, kills, es) as f32;
                    let my_ew = inp.exp_weights[slot as usize].clamp(0.35, 5.0);
                    let solo_overextend_pen = if !vip
                        && post_atk_cnt >= 2
                        && !post_rec_net
                        && manhattan(tx, ty, sq_x, sq_y) > 5
                    {
                        -2_400.0
                    } else {
                        0.0
                    };
                    let mut asc = 5_800.0
                        + (if kills { 4_600.0 } else { (dmg as f32) * 7.5 })
                        + (if es == focus_foe { 1_800.0 } else { 0.0 })
                        + (if post_rec_net && !(hp_r >= 0.85 && other_needs_rec) { 1_200.0 } else { 0.0 })
                        + tdef * 12.0
                        + exp_e * 38.0 * my_ew
                        + solo_overextend_pen
                        - ((counter_dmg + post_inc) as f32) * (if vip { 4.8 } else { 2.6 })
                        - (if post_atk_cnt >= 2 && !post_rec_net { (post_atk_cnt as f32) * 950.0 } else { 0.0 })
                        - (if active_near_sq && post_wake > 0 { (post_wake as f32) * 1_050.0 } else { 0.0 })
                        - (if in_ambush { 2_400.0 } else { 0.0 });

                    // Soften-for-carry bonus / kill-steal check (ONLY if primary funnel carry acts later & can safely finish `es`!)
                    if funnel_later && !prot {
                        if let Some(fs) = funnel_slot {
                            let fu_a = &cur_sim.units[fs as usize];
                            let fo_a = cur_sim.officer_of(fs);
                            let f_dmg = physical_damage(
                                attack_power(fo_a, fu_a.morale, &st.items),
                                defence_power(eo, eu.morale, &st.items),
                                fo_a.cls,
                                eo.cls,
                                cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                                rem_h.max(1) as u16,
                                false,
                            ) as i32;
                            let f_dist = manhattan(fu_a.x as usize, fu_a.y as usize, eu.x as usize, eu.y as usize);
                            let f_reach = (move_points(fo_a, &st.items) as usize) + 1;
                            if f_dist <= f_reach {
                                let after_h = rem_h - dmg;
                                if !kills && after_h > 0 && after_h <= f_dmg {
                                    asc += 2_600.0; // Perfect soften into guaranteed carry kill!
                                } else if kills && rem_h <= f_dmg && post_inc < (fo_a.hp as i32) * 45 / 100 {
                                    asc -= 4_800.0; // Yield guaranteed safe kill to primary hyper-carry!
                                }
                            }
                        }
                    }

                    if asc > best_sc {
                        best_sc = asc;
                        best_act = Some(DirectAction {
                            slot,
                            dest_x: tx as u8,
                            dest_y: ty as u8,
                            kind: DirectKind::Attack,
                            id: 0,
                            target: es,
                        });
                    }
                }
            }
        }

        let chosen = best_act.or(fallback_act);
        if let Some(act) = chosen {
            let nx = act.dest_x as usize;
            let ny = act.dest_y as usize;
            let (_, _, wk, _, _) = tile_threat(st, &cur_sim, &alive_enemies, dead_mask, awake_wait_mask, slot, nx, ny);
            if wk > 0 {
                puller_assigned = true;
            }
            if act.kind == DirectKind::Attack && act.target != NONE {
                let es = act.target;
                let eu = &cur_sim.units[es as usize];
                let eo = cur_sim.officer_of(es);
                let dmg = physical_damage(
                    atk,
                    defence_power(eo, eu.morale, &st.items),
                    o.cls,
                    eo.cls,
                    cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                    foe_rem_hp[es as usize].max(1) as u16,
                    false,
                ) as i32;
                foe_rem_hp[es as usize] = (foe_rem_hp[es as usize] - dmg).max(0);
                if foe_rem_hp[es as usize] == 0 {
                    dead_mask |= 1u32 << es;
                }
            } else if act.kind == DirectKind::Item && act.target != NONE && act.id < 8 {
                let item_id = o.items[act.id as usize];
                if (0x22..=0x2a).contains(&item_id) {
                    let es = act.target;
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let elem = 2 - (item_id - 0x22) / 3;
                    let p = (item_id - 0x22) % 3;
                    let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                    let max_d = est_tactic_damage(o, eo, elem * 5 + p, eterr, cur_sim.weather, true);
                    foe_rem_hp[es as usize] = (foe_rem_hp[es as usize] - max_d).max(0);
                    if foe_rem_hp[es as usize] == 0 {
                        dead_mask |= 1u32 << es;
                    }
                } else if let Some(spec) = healing_item_spec(item_id) {
                    if (spec.kind & 1) != 0 && (act.target as usize) < PLAYER_SLOTS {
                        let amh = max_hp(cur_sim.officer_of(act.target));
                        let ao = cur_sim.officer_of_mut(act.target);
                        ao.hp = ao.hp.saturating_add(spec.base_hp).min(amh);
                    }
                }
            } else if act.kind == DirectKind::Wait {
                for &(da, de) in &free_duels {
                    if da == slot
                        && manhattan(nx, ny, cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize) == 1
                    {
                        foe_rem_hp[de as usize] = 0;
                        dead_mask |= 1u32 << de;
                    }
                }
            }
            // Update virtual grid for collision avoidance
            let ox = cur_sim.units[slot as usize].x as usize;
            let oy = cur_sim.units[slot as usize].y as usize;
            if ox != nx || oy != ny {
                cur_sim.unit_at[oy * st.width + ox] = NONE;
                cur_sim.unit_at[ny * st.width + nx] = slot;
                cur_sim.units[slot as usize].x = act.dest_x;
                cur_sim.units[slot as usize].y = act.dest_y;
            }
            reserved_cells.push((nx, ny));
            raw_actions.push(act);
        }
    }

    resolve_execution_order(st, sim, &raw_actions).unwrap_or(raw_actions)
}

#[allow(clippy::too_many_arguments)]
fn run_closeout_turn(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    actors: &[u8],
    alive_enemies: &[u8],
    goal_maps: &[Option<Vec<u16>>; 4],
    ending_duel: Option<(u8, u8)>,
    rem_left: i32,
) -> Vec<DirectAction> {
    let st = &inp.st;
    let mut cur_sim = sim.clone();
    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut range_buf = [NONE; 28];
    let mut raw_actions: Vec<DirectAction> = Vec::with_capacity(actors.len());
    let mut reserved_cells: Vec<(usize, usize)> = Vec::with_capacity(actors.len());
    let mut foe_rem_hp: [i32; UNIT_SLOTS] = [0; UNIT_SLOTS];
    for &es in alive_enemies {
        foe_rem_hp[es as usize] = sim.officer_of(es).hp as i32;
    }
    let mut dead_mask: u32 = 0;

    // Order closeout:
    // 0) Softeners / lower-weight units
    // 1) Highest exp_weights non-finisher carry (takes final sandbag kill EXP!)
    // 2) Ending duelist OR +50 exit-bonus runner LAST (so sandbag is killed BEFORE the battle ends!)
    let exit_blocked_by_boss = !inp.rout_victory_only
        && ctx.boss_slot != NONE
        && sim.units[ctx.boss_slot as usize].status == status::FIELD
        && inp.escape_coords.len() == 1
        && {
            let bu = &sim.units[ctx.boss_slot as usize];
            inp.escape_coords[0] == (bu.x, bu.y)
        };
    let prefer_exit_closeout = inp.exit_bonus_exp > inp.combat_bonus_exp
        && !inp.escape_coords.is_empty()
        && !exit_blocked_by_boss;
    let exit_runner = if prefer_exit_closeout {
        actors.iter().copied().find(|&s| ctx.can_trigger_exit(inp, s))
    } else {
        None
    };
    let mut ordered_actors: Vec<u8> = actors.to_vec();
    let vip_slot = ordered_actors.iter().copied().find(|&s| ctx.is_vip(s));
    let carry_finisher = ordered_actors
        .iter()
        .copied()
        .filter(|&s| {
            let is_d = ending_duel.map_or(false, |(da, _)| da == s);
            let is_ex = exit_runner == Some(s);
            let oo = sim.officer_of(s);
            !is_d && !is_ex && oo.level < 99 && CLASS_RANGE[oo.cls as usize] != NONE
        })
        .max_by(|&a, &b| inp.exp_weights[a as usize].total_cmp(&inp.exp_weights[b as usize]).then_with(|| b.cmp(&a)));
    ordered_actors.sort_by_key(|&s| {
        let is_d = ending_duel.map_or(false, |(da, _)| da == s) && exit_runner.is_none();
        let is_ex = exit_runner == Some(s);
        let is_cf = carry_finisher == Some(s);
        let grp = if is_ex || is_d { 2u8 } else if is_cf { 1u8 } else { 0u8 };
        (grp, s)
    });

    for (ci_idx, &slot) in ordered_actors.iter().enumerate() {
        let u = &cur_sim.units[slot as usize];
        let o = cur_sim.officer_of(slot);
        let vip = ctx.is_vip(slot);
        let mt = cur_sim.move_type_of(u);
        let atk = attack_power(o, u.morale, &st.items);
        let atk_range = CLASS_RANGE[o.cls as usize];
        let tiles = reachable_tiles(st, &cur_sim, slot, &mut grid_buf);
        if tiles.is_empty() {
            continue;
        }
        let is_exit_runner = exit_runner == Some(slot);
        let is_duelist = !prefer_exit_closeout && ending_duel.map_or(false, |(da, _)| da == slot);
        let duel_foe = ending_duel.map(|(_, de)| de);
        let vip_later = !vip && vip_slot.map_or(false, |vs| ordered_actors[ci_idx + 1..].contains(&vs));
        let vip_in_danger = vip_slot.map_or(false, |vs| {
            let vo = cur_sim.officer_of(vs);
            (vo.hp as i32) * 100 < (max_hp(vo).max(1) as i32) * 42
        });
        let non_boss_alive = alive_enemies.iter().any(|&es| {
            ((dead_mask >> es) & 1) == 0 && (inp.rout_victory_only || es != ctx.boss_slot)
        });
        let alive_rem_cnt = alive_enemies.iter().filter(|&&es| ((dead_mask >> es) & 1) == 0).count();
        let mh_i = max_hp(o).max(1) as i32;
        let hp_r_co = (o.hp as f32) / (mh_i as f32);

        let mut best_act: Option<DirectAction> = None;
        let mut best_sc = f32::NEG_INFINITY;

        for &(tx, ty) in &tiles {
            if reserved_cells.contains(&(tx, ty)) {
                continue;
            }
            if let Some((da, de)) = ending_duel {
                let eu = &cur_sim.units[de as usize];
                if manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1 && tiles.len() > 1 {
                    if prefer_exit_closeout && da == slot && rem_left > 2 && !vip_in_danger {
                        continue; // Never accidentally trigger +0-bonus ending duel during +50 exit closeout!
                    }
                    if !is_duelist && !prefer_exit_closeout {
                        continue; // Keep adjacent duel tiles open for the ending duelist!
                    }
                }
            }
            let idx = ty * st.width + tx;
            let (total_inc, _, _, _, _) = tile_threat(st, &cur_sim, alive_enemies, dead_mask, 0, slot, tx, ty);
            let vip_safe_floor = (mh_i * 32 / 100).max(110);
            let non_vip_pen = if rem_left <= 3 { -6_000.0 } else { -35_000.0 };
            let die_pen = if total_inc + (if vip { 55 } else { 30 }) >= (o.hp as i32) {
                if vip { -80_000.0 } else { non_vip_pen }
            } else if vip && total_inc > 0 && (o.hp as i32) - total_inc < vip_safe_floor {
                if is_exit_runner && rem_left <= 6 { -2_500.0 } else { -45_000.0 }
            } else {
                0.0
            };
            // Only peel teammates away from goal_maps to finish a single leftover sandbag (<=2 foes);
            // when escorting exit runner through multiple guards, march WITH exit runner along goal_maps!
            let peel_for_sandbag = !is_duelist
                && !is_exit_runner
                && non_boss_alive
                && alive_rem_cnt <= 2
                && (ending_duel.is_some() || prefer_exit_closeout);
            let gd = if peel_for_sandbag {
                alive_enemies
                    .iter()
                    .filter(|&&es| ((dead_mask >> es) & 1) == 0 && es != ctx.boss_slot)
                    .map(|&es| manhattan(tx, ty, cur_sim.units[es as usize].x as usize, cur_sim.units[es as usize].y as usize))
                    .min()
                    .unwrap_or(10) as f32
            } else {
                goal_maps[mt].as_deref().map_or(0u16, |gm| gm[idx]).min(80) as f32
            };

            // +50 team-bonus exit runner: walk straight onto exit tile (after teammates claim final sandbag kill or when clock <= 2)!
            if is_exit_runner {
                let on_exit = ctx.escape_cells.get(idx).copied().unwrap_or(false);
                let trigger_exit = !non_boss_alive || rem_left <= 2 || alive_rem_cnt > 2 || vip_in_danger;
                let e_sc = if on_exit && trigger_exit {
                    55_000.0 // Instant +50 team bonus win before enemy phase -> ZERO incoming damage!
                } else if on_exit && !trigger_exit {
                    -20_000.0 // Wait 1 turn right outside exit while carries finish sandbag!
                } else {
                    22_000.0 - gd * 450.0 - (total_inc as f32) * 5.0 + die_pen
                };
                if e_sc > best_sc {
                    best_sc = e_sc;
                    best_act = Some(DirectAction {
                        slot,
                        dest_x: tx as u8,
                        dest_y: ty as u8,
                        kind: DirectKind::Wait,
                        id: 0,
                        target: NONE,
                    });
                }
                continue;
            }

            // Ending duelist: walk straight adjacent to boss (battle ends IMMEDIATELY before enemy phase!)
            // If a non-boss sandbag is still alive AND we have spare travel turns after attacking from (tx, ty), claim the kill first!
            if is_duelist {
                if let Some(de) = duel_foe {
                    let eu = &cur_sim.units[de as usize];
                    let d_de = manhattan(tx, ty, eu.x as usize, eu.y as usize);
                    let boss_charging = eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT && (eu.flags & unit_flag::CONFUSED) == 0;
                    let trigger_now = !non_boss_alive || rem_left <= 2 || boss_charging || vip_in_danger;
                    let d_sc = if d_de == 1 && trigger_now {
                        50_000.0 // Instant win before enemy phase -> ZERO incoming damage!
                    } else if d_de == 1 && !trigger_now {
                        -20_000.0 // Don't prematurely end battle before carry finishes sandbag when turns remain!
                    } else {
                        20_000.0 - gd * 400.0 - (total_inc as f32) * 3.0 + die_pen
                    };
                    if d_sc > best_sc {
                        best_sc = d_sc;
                        best_act = Some(DirectAction {
                            slot,
                            dest_x: tx as u8,
                            dest_y: ty as u8,
                            kind: DirectKind::Wait,
                            id: 0,
                            target: NONE,
                        });
                    }
                    let my_mp_co = (move_points(o, &st.items) as usize).max(2);
                    let travel_t = ((gd as usize).saturating_sub(1) + my_mp_co - 1) / my_mp_co;
                    if !trigger_now
                        && d_de > 1
                        && (travel_t as i32) + 2 <= rem_left
                        && atk_range != NONE
                        && o.cls != CLASS_BAND
                        && o.cls != CLASS_SUPPLY
                    {
                        let nf = units_in_range_into(st, &cur_sim, slot, atk_range, tx, ty, false, None, &mut range_buf);
                        for fi in 0..nf {
                            let es = range_buf[fi];
                            if es == de || es == ctx.boss_slot || ((dead_mask >> es) & 1) != 0 {
                                continue;
                            }
                            let seu = &cur_sim.units[es as usize];
                            let seo = cur_sim.officer_of(es);
                            let rem_h = foe_rem_hp[es as usize];
                            let dmg = physical_damage(
                                atk,
                                defence_power(seo, seu.morale, &st.items),
                                o.cls,
                                seo.cls,
                                cur_sim.terrain_at(st, seu.x as usize, seu.y as usize),
                                rem_h.max(1) as u16,
                                false,
                            ) as i32;
                            let kills = dmg >= rem_h;
                            let (post_inc, _, _, _, _) = if kills {
                                tile_threat(st, &cur_sim, alive_enemies, dead_mask | (1u32 << es), 0, slot, tx, ty)
                            } else {
                                (total_inc, 0, 0, 0, 0)
                            };
                            if post_inc + 60 < (o.hp as i32) {
                                let k_sc = 23_000.0
                                    + (if kills { 7_000.0 } else { (dmg as f32) * 5.0 })
                                    - gd * 200.0
                                    - (post_inc as f32) * 3.0;
                                if k_sc > best_sc {
                                    best_sc = k_sc;
                                    best_act = Some(DirectAction {
                                        slot,
                                        dest_x: tx as u8,
                                        dest_y: ty as u8,
                                        kind: DirectKind::Attack,
                                        id: 0,
                                        target: es,
                                    });
                                }
                            }
                        }
                    }
                    continue;
                }
            }

            // Wounded non-finisher teammate during duel/exit closeout: prioritize zero-damage survival over marching into foes!
            let hold_safe_bias = !vip && hp_r_co < 0.45 && (ending_duel.is_some() || prefer_exit_closeout) && total_inc == 0;
            let wsc = 1_000.0
                + (if hold_safe_bias { 2_200.0 } else { -gd * 120.0 })
                - (total_inc as f32) * (if vip { 8.0 } else { 3.5 })
                + die_pen;
            if wsc > best_sc {
                best_sc = wsc;
                best_act = Some(DirectAction {
                    slot,
                    dest_x: tx as u8,
                    dest_y: ty as u8,
                    kind: DirectKind::Wait,
                    id: 0,
                    target: NONE,
                });
            }

            if atk_range != NONE && o.cls != CLASS_BAND && o.cls != CLASS_SUPPLY {
                let nf = units_in_range_into(st, &cur_sim, slot, atk_range, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    if ((dead_mask >> es) & 1) != 0 {
                        continue;
                    }
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let rem_h = foe_rem_hp[es as usize];
                    let dmg = physical_damage(
                        atk,
                        defence_power(eo, eu.morale, &st.items),
                        o.cls,
                        eo.cls,
                        cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                        rem_h.max(1) as u16,
                        false,
                    ) as i32;
                    let kills = dmg >= rem_h;
                    if is_protected_defect_target(inp, &cur_sim, es, rem_left)
                        && (kills || (dmg * 3 / 2) >= rem_h || rem_h - dmg < 240)
                    {
                        continue;
                    }
                    // Never prematurely end the battle via a +0 boss kill while our exit runner is claiming a +50 team exit!
                    if prefer_exit_closeout
                        && exit_runner.is_some()
                        && !inp.rout_victory_only
                        && es == ctx.boss_slot
                        && (kills || (dmg * 3 / 2) + 30 >= rem_h)
                        && rem_left > 1
                    {
                        continue;
                    }
                    let instant_win_kill = kills && es == ctx.boss_slot && !inp.rout_victory_only;
                    let my_at = CLASS_ATTACK_TYPE[o.cls as usize];
                    let my_cnt = my_at == 0 || my_at == 2 || my_at == 5;
                    let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
                    let c_dmg = if kills || !my_cnt || e_at != 0 || eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || (eu.flags & unit_flag::CONFUSED) != 0 {
                        0
                    } else {
                        physical_damage(
                            attack_power(eo, eu.morale, &st.items),
                            defence_power(o, u.morale, &st.items),
                            eo.cls,
                            o.cls,
                            cur_sim.terrain_idx(st, idx),
                            o.hp,
                            true,
                        ) as i32
                    };
                    let post_inc = if instant_win_kill {
                        0
                    } else if kills {
                        tile_threat(st, &cur_sim, alive_enemies, dead_mask | (1u32 << es), 0, slot, tx, ty).0
                    } else {
                        total_inc
                    };
                    let atk_die_pen = if instant_win_kill {
                        0.0
                    } else if c_dmg + (if vip { 40 } else { 15 }) >= (o.hp as i32) {
                        -500_000.0 // Immediate player-phase counterattack suicide (kills attacker BEFORE ending duel!)
                    } else if c_dmg + post_inc + (if vip { 55 } else { 25 }) >= (o.hp as i32) {
                        if vip { -250_000.0 } else { non_vip_pen - 12_000.0 }
                    } else if vip && (c_dmg + post_inc) > 0 && (o.hp as i32) - (c_dmg + post_inc) < vip_safe_floor {
                        -65_000.0
                    } else {
                        0.0
                    };
                    let exp_e = combat_exp(true, o.level, eo.level, kills, es) as f32;
                    let boss_b = if es == ctx.boss_slot && ending_duel.is_none() { 6_000.0 } else { 0.0 };
                    let mut vip_funnel_b = 0.0f32;
                    if vip_later && rem_left >= 2 && es != ctx.boss_slot {
                        if let Some(vs) = vip_slot {
                            let vu = &cur_sim.units[vs as usize];
                            let vo = cur_sim.officer_of(vs);
                            let v_dmg = physical_damage(
                                attack_power(vo, vu.morale, &st.items),
                                defence_power(eo, eu.morale, &st.items),
                                vo.cls,
                                eo.cls,
                                cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                                rem_h.max(1) as u16,
                                false,
                            ) as i32;
                            if manhattan(vu.x as usize, vu.y as usize, eu.x as usize, eu.y as usize)
                                <= (move_points(vo, &st.items) as usize) + 1
                            {
                                let after_h = rem_h - dmg;
                                if !kills && after_h > 0 && after_h <= v_dmg {
                                    vip_funnel_b = 3_000.0;
                                } else if kills && rem_h <= v_dmg {
                                    vip_funnel_b = -6_000.0;
                                }
                            }
                        }
                    }
                    let asc = 5_000.0
                        + boss_b
                        + (if kills { 5_500.0 } else { (dmg as f32) * 8.0 })
                        + exp_e * 60.0
                        + vip_funnel_b
                        - ((c_dmg + post_inc) as f32) * (if vip { 6.0 } else { 2.5 })
                        + atk_die_pen;
                    if asc > best_sc {
                        best_sc = asc;
                        best_act = Some(DirectAction {
                            slot,
                            dest_x: tx as u8,
                            dest_y: ty as u8,
                            kind: DirectKind::Attack,
                            id: 0,
                            target: es,
                        });
                    }
                }
            }
        }

        if let Some(act) = best_act {
            if act.kind == DirectKind::Attack && act.target != NONE {
                let es = act.target;
                let eu = &cur_sim.units[es as usize];
                let eo = cur_sim.officer_of(es);
                let dmg = physical_damage(
                    atk,
                    defence_power(eo, eu.morale, &st.items),
                    o.cls,
                    eo.cls,
                    cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                    foe_rem_hp[es as usize].max(1) as u16,
                    false,
                ) as i32;
                foe_rem_hp[es as usize] = (foe_rem_hp[es as usize] - dmg).max(0);
                if foe_rem_hp[es as usize] == 0 {
                    dead_mask |= 1u32 << es;
                }
            }
            let ox = cur_sim.units[slot as usize].x as usize;
            let oy = cur_sim.units[slot as usize].y as usize;
            let nx = act.dest_x as usize;
            let ny = act.dest_y as usize;
            if ox != nx || oy != ny {
                cur_sim.unit_at[oy * st.width + ox] = NONE;
                cur_sim.unit_at[ny * st.width + nx] = slot;
                cur_sim.units[slot as usize].x = act.dest_x;
                cur_sim.units[slot as usize].y = act.dest_y;
            }
            reserved_cells.push((nx, ny));
            raw_actions.push(act);
        }
    }

    resolve_execution_order(st, sim, &raw_actions).unwrap_or(raw_actions)
}

#[allow(clippy::too_many_arguments)]
fn run_phase_b_farm(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    actors: &mut Vec<u8>,
    alive_enemies: &[u8],
    sb: u8,
    boss_guard: Option<(u8, usize, usize, usize, bool)>,
    ending_duel: Option<(u8, u8)>,
    rec_pool: &[(usize, usize)],
    rec_maps: &[Option<Vec<u16>>; 4],
    rem_left: i32,
    stop_buf: i32,
) -> Vec<DirectAction> {
    let st = &inp.st;
    let sbu = &sim.units[sb as usize];
    let sbo = sim.officer_of(sb);
    let sbx = sbu.x as usize;
    let sby = sbu.y as usize;
    let sb_on_rec = on_recovery_terrain_sim(st, sim, sbx, sby);
    let sb_is_archer = CLASS_ATTACK_TYPE[sbo.cls as usize] == 1;
    let sb_confused = (sbu.flags & unit_flag::CONFUSED) != 0;
    let sb_wants_rec = !sb_on_rec && is_weak(sim, sbu);

    // Nearest recovery tile to sandbag (outside WAIT-boss reach)
    let sb_target_rec: Option<(usize, usize)> = rec_pool
        .iter()
        .copied()
        .min_by_key(|&(rx, ry)| manhattan(rx, ry, sbx, sby));

    // When sandbag occupies OR wants its nearest recovery tile and other recovery tiles exist, route wounded allies to OTHER beds!
    let alt_rec_pool: Vec<(usize, usize)> = if (sb_wants_rec || sb_on_rec) && rec_pool.len() >= 2 {
        rec_pool
            .iter()
            .copied()
            .filter(|&p| Some(p) != sb_target_rec && p != (sbx, sby))
            .collect()
    } else {
        Vec::new()
    };
    let mut alt_rec_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];

    // Distance maps to sandbag and (if safe HOLD/on_rec) boss
    let boss_farmable = if let Some((bs, bx, by, _, is_hold)) = boss_guard {
        bs != sb && (is_hold || on_recovery_terrain_sim(st, sim, bx, by))
    } else {
        false
    };
    let mut sb_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    let mut boss_maps: [Option<Vec<u16>>; 4] = [None, None, None, None];
    for &s in actors.iter() {
        let mt = sim.move_type_of(&sim.units[s as usize]);
        if sb_maps[mt].is_none() {
            sb_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, &[(sbx, sby)], mt, false, None));
        }
        if !alt_rec_pool.is_empty() && alt_rec_maps[mt].is_none() {
            alt_rec_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, &alt_rec_pool, mt, false, None));
        }
        if boss_farmable && boss_maps[mt].is_none() {
            if let Some((_, bx, by, _, _)) = boss_guard {
                boss_maps[mt] = Some(distance_map_to_with_overrides(st, &sim.terrain_overrides, &[(bx, by)], mt, false, None));
            }
        }
    }

    let hard_hold_target = sbu.mode == ai_mode::HOLD && !sb_is_archer && !sb_confused;
    let vip_phase_b_thr = if hard_hold_target {
        0.86
    } else if !sb_is_archer && !sb_confused {
        0.74
    } else {
        0.58
    };
    let ally_phase_b_thr = if hard_hold_target {
        0.84
    } else if !sb_is_archer && !sb_confused {
        0.62
    } else {
        0.56
    };
    let any_wounded_b = actors.iter().any(|&s| {
        let o = sim.officer_of(s);
        let mh = max_hp(o).max(1) as f32;
        let hr = (o.hp as f32) / mh;
        (ctx.is_vip(s) && hr < vip_phase_b_thr) || (!ctx.is_vip(s) && hr < ally_phase_b_thr)
    });

    // Priority order:
    // 0) Healthy units sitting ON a recovery tile vacate FIRST when a wounded ally needs the bed!
    // 1) Wounded allies shuttle to recovery tiles
    // 2) Healthy melee pokers act BEFORE Band/Supply/Sorcerer healers so a safe counterattack scratch
    //    unlocks same-turn 4-MP #21 (+12 EXP) & 6-MP #24 (+12 EXP) heals (6x EXP/MP vs 16/24-MP #30/#33)!
    // 3) Highest exp_weights carries (< Lv.99) get priority within each bucket!
    actors.sort_by_key(|&s| {
        let u = &sim.units[s as usize];
        let o = sim.officer_of(s);
        let mh = max_hp(o).max(1) as f32;
        let hp_r = (o.hp as f32) / mh;
        let vip = ctx.is_vip(s);
        let on_rec_now = on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize);
        let vacate_first = if any_wounded_b && on_rec_now && hp_r >= 0.85 { 0u8 } else { 1u8 };
        let wounded = if (vip && hp_r < vip_phase_b_thr) || (!vip && hp_r < ally_phase_b_thr) { 0u8 } else { 1u8 };
        let is_support_caster = matches!(o.cls, CLASS_BAND | CLASS_SUPPLY | CLASS_SORCERER);
        let poke_before_heal = if is_support_caster { 1u8 } else { 0u8 };
        let ew_key = if o.level >= 99 {
            0i32
        } else {
            -((inp.exp_weights[s as usize].clamp(0.0, 10.0) * 100.0) as i32)
        };
        (vacate_first, wounded, poke_before_heal, ew_key, o.level, o.exp, s)
    });

    let mut cur_sim = sim.clone();
    let mut grid_buf = vec![NONE; st.width * st.height];
    let mut range_buf = [NONE; 28];
    let mut raw_actions: Vec<DirectAction> = Vec::with_capacity(actors.len());
    let mut reserved_cells: Vec<(usize, usize)> = Vec::with_capacity(actors.len());
    let mut rem_hp: [i32; UNIT_SLOTS] = [0; UNIT_SLOTS];
    let mut rem_mor: [i32; UNIT_SLOTS] = [0; UNIT_SLOTS];
    for &es in alive_enemies {
        rem_hp[es as usize] = sim.officer_of(es).hp as i32;
        rem_mor[es as usize] = sim.units[es as usize].morale as i32;
    }
    let mut tank_assigned = false;

    for (bi_idx, &slot) in actors.iter().enumerate() {
        let u = &cur_sim.units[slot as usize];
        let o = cur_sim.officer_of(slot);
        let mh = max_hp(o).max(1) as i32;
        let hp_r = (o.hp as f32) / (mh as f32);
        let vip = ctx.is_vip(slot);
        let mt = cur_sim.move_type_of(u);
        let atk = attack_power(o, u.morale, &st.items);
        let atk_range = CLASS_RANGE[o.cls as usize];
        let my_at = CLASS_ATTACK_TYPE[o.cls as usize];
        let my_can_be_countered = my_at == 0 || my_at == 2 || my_at == 5;
        let is_wounded = (vip && hp_r < vip_phase_b_thr) || (!vip && hp_r < ally_phase_b_thr);
        let is_crit_wounded = (vip && hp_r < 0.42) || (!vip && hp_r < 0.45);
        let margin = if vip { 95 } else { 65 };
        let is_ending_duelist = ending_duel.map_or(false, |(da, _)| da == slot);
        let other_needs_rec = actors[bi_idx + 1..].iter().any(|&os| {
            let oo = cur_sim.officer_of(os);
            let omh = max_hp(oo).max(1) as f32;
            let ohr = (oo.hp as f32) / omh;
            (ctx.is_vip(os) && ohr < vip_phase_b_thr) || (!ctx.is_vip(os) && ohr < ally_phase_b_thr)
        });

        let mut castable = [0u8; TACTIC_COUNT];
        let castable_len = castable_tactics_into(o, u.mp, &st.learn, &mut castable);
        let tiles = reachable_tiles(st, &cur_sim, slot, &mut grid_buf);
        if tiles.is_empty() {
            continue;
        }

        // Keep ending/defect duelist within closeout striking distance right before stop_buf (not 11 turns early!)
        let duelist_stage_near_boss = is_ending_duelist && rem_left <= stop_buf + 1;
        let can_exit_here = !inp.escape_coords.is_empty() && ctx.can_trigger_exit(inp, slot);

        let mut best_act: Option<DirectAction> = None;
        let mut best_sc = f32::NEG_INFINITY;
        let mut fallback_act: Option<DirectAction> = None;
        let mut fallback_sc = f32::NEG_INFINITY;

        for &(tx, ty) in &tiles {
            if reserved_cells.contains(&(tx, ty)) {
                continue;
            }
            let idx = ty * st.width + tx;
            // NEVER trigger an early exit during Phase B farming!
            if can_exit_here && ctx.escape_cells.get(idx).copied().unwrap_or(false) {
                continue;
            }
            // NEVER trigger an ending duel during Phase B!
            if let Some((da, de)) = ending_duel {
                if da == slot
                    && manhattan(tx, ty, cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize) == 1
                {
                    continue;
                }
            }
            // Don't wake non-HOLD boss during Phase B (VIP NEVER enters non-HOLD boss guard radius even if sb is inside!)
            let sb_inside_boss_guard = boss_guard.map_or(false, |(bs, bx, by, br, is_hold)| {
                bs != sb && !is_hold && br > 0 && manhattan(sbx, sby, bx, by) <= br + 1
            });
            if !sb_inside_boss_guard || vip {
                if let Some((bs, bx, by, br, is_hold)) = boss_guard {
                    if bs != sb && !is_hold && br > 0 && manhattan(tx, ty, bx, by) <= br {
                        continue;
                    }
                }
            }

            let is_rec = on_recovery_terrain_sim(st, &cur_sim, tx, ty);
            let (total_inc, _, _, _, fast_inc) = tile_threat(st, &cur_sim, alive_enemies, 0, 0, slot, tx, ty);
            let rec_heals_net = is_rec && total_inc < 185 && (o.hp as i32) > total_inc + margin;
            let d_sb = manhattan(tx, ty, sbx, sby);
            let active_rec_map = if !alt_rec_pool.is_empty() && !((vip && is_wounded) || is_crit_wounded) {
                &alt_rec_maps[mt]
            } else {
                &rec_maps[mt]
            };
            let rec_d = active_rec_map.as_deref().map_or(0u16, |rm| rm[idx]).min(60) as f32;
            let sb_d = sb_maps[mt].as_deref().map_or(d_sb as u16, |sm| sm[idx]).min(60) as f32;

            let fb = (if total_inc == 0 { 12_000.0 } else { -(total_inc as f32) * 14.0 })
                - (if vip && !rec_heals_net { (fast_inc as f32) * 8.0 } else { 0.0 })
                + (d_sb as f32) * 260.0
                + (if rec_heals_net { 800.0 } else { -rec_d * 80.0 });
            if fb > fallback_sc {
                fallback_sc = fb;
                fallback_act = Some(DirectAction {
                    slot,
                    dest_x: tx as u8,
                    dest_y: ty as u8,
                    kind: DirectKind::Wait,
                    id: 0,
                    target: NONE,
                });
            }

            // Hard survival invariant (regen happens AFTER enemy phase! Never reject 0-damage safe tiles!)
            if total_inc > 0 && total_inc + (if vip && !rec_heals_net { fast_inc } else { 0 }) + margin >= (o.hp as i32) {
                continue;
            }

            let sb_damaged = (sbo.hp as i32) * 100 < (max_hp(sbo).max(1) as i32) * 92;
            let on_sb_rec = sb_target_rec == Some((tx, ty))
                && (sb_wants_rec || (!is_wounded && sb_damaged))
                && !((vip && is_wounded) || is_crit_wounded);
            let blocks_sb_path = sb_wants_rec && (d_sb == 1 || (sb_is_archer && d_sb == 2));
            let bed_vacate_pen = if is_rec && hp_r >= 0.85 && other_needs_rec { -2_800.0 } else { 0.0 };

            // Option A: Positioning / Recovery Shuttle / Counterattack Tanking / Staging
            let mut wait_sc = if is_wounded && !(total_inc == 0 && (sb_is_archer || sb_confused) && !is_crit_wounded) {
                4_200.0
                    + (if rec_heals_net && !on_sb_rec {
                        2_800.0
                    } else if total_inc == 0 {
                        1_800.0 - rec_d * 240.0
                    } else {
                        -rec_d * 240.0 + (d_sb as f32) * 180.0
                    })
                    + (if on_sb_rec { -4_000.0 } else { 0.0 })
                    + (if blocks_sb_path { -1_800.0 } else { 0.0 })
                    - (total_inc as f32) * 9.5
            } else if duelist_stage_near_boss {
                let stage_xy = ending_duel
                    .map(|(_, de)| (cur_sim.units[de as usize].x as usize, cur_sim.units[de as usize].y as usize))
                    .or_else(|| boss_guard.map(|(_, bx, by, _, _)| (bx, by)));
                let b_d = stage_xy.map_or(0.0, |(bx, by)| {
                    let md = manhattan(tx, ty, bx, by);
                    if md == 2 || md == 3 { 0.0 } else { md.abs_diff(2) as f32 }
                });
                3_600.0 - b_d * 250.0 + (if rec_heals_net && !other_needs_rec { 350.0 } else { 0.0 }) - (total_inc as f32) * 3.0
            } else {
                // Healthy unit: actively close in to farm `sb` / `boss_farmable` without letting safe `total_inc` paralyze approach!
                let safe_inc_w = if total_inc <= (o.hp as i32 * 45) / 100 { 0.45 } else { 2.5 };
                let mut ws = 1_200.0 - (total_inc as f32) * safe_inc_w;
                let non_hold_boss = boss_guard.map_or(false, |(_, _, _, _, is_hold)| !is_hold);
                if vip && !rec_heals_net && (!sb_is_archer || non_hold_boss) && !sb_confused && total_inc > 0 {
                    ws -= 2_000.0; // VIP never Wait-steps into melee/non-HOLD-boss reach for zero EXP!
                }
                if on_sb_rec {
                    ws -= 4_000.0; // Vacate recovery tile so wounded sandbag heals +150..250/turn!
                } else if blocks_sb_path {
                    ws -= 2_800.0; // Release ZOC / Archer range-2 so wounded sandbag sprints onto recovery tile!
                } else if sb_on_rec {
                    if d_sb == 1 && (!vip || sb_is_archer || sb_confused) {
                        ws += if sb_is_archer || sb_confused { 2_400.0 } else { 1_600.0 };
                    } else if vip && !sb_is_archer && !sb_confused && d_sb <= 2 {
                        ws -= 1_200.0;
                    } else {
                        ws -= sb_d * 240.0;
                    }
                    if rec_heals_net && !other_needs_rec {
                        ws += 300.0;
                    }
                } else if sb_wants_rec {
                    if let Some((nrx, nry)) = sb_target_rec {
                        let d_tr = manhattan(tx, ty, nrx, nry);
                        let sb_d_tr = manhattan(sbx, sby, nrx, nry);
                        if d_tr >= sb_d_tr && sb_d_tr > 2 {
                            // Never linger behind a weak sandbag (pulls it away from its target recovery tile!)
                            ws -= 2_400.0 + (d_tr as f32) * 120.0;
                        } else if d_tr == 2 || d_tr == 3 {
                            ws += 1_100.0;
                        } else {
                            ws -= (d_tr.abs_diff(2) as f32) * 180.0;
                        }
                        // If a WAIT sandbag may need >1 move across terrain to reach its recovery tile, one healthy non-VIP ally
                        // stays inside its wake reach on the recovery-tile side so it marches onto the bed instead of sleeping!
                        let sb_mp = move_points(sbo, &st.items) as usize;
                        if !vip
                            && sbu.mode == ai_mode::WAIT
                            && sb_d_tr >= sb_mp.saturating_sub(1).max(2)
                            && d_tr < sb_d_tr
                            && d_sb > 1
                            && d_sb <= sb_mp + 1
                            && !is_wounded
                        {
                            ws += 950.0;
                        }
                    }
                    if rec_heals_net && !on_sb_rec && !other_needs_rec {
                        ws += 300.0;
                    }
                } else if sb_is_archer {
                    if d_sb == 1 {
                        ws += 2_100.0;
                    } else {
                        ws -= sb_d * 220.0;
                    }
                } else if !tank_assigned && total_inc > 0 && rec_heals_net && !other_needs_rec && (o.hp as i32) - total_inc > margin + 40 {
                    // Immortal recovery-tile counterattack tank (+150..250 HP/turn >= incoming dmg!)
                    ws += 2_400.0 - sb_d * 80.0;
                } else {
                    if rec_heals_net && !other_needs_rec {
                        ws += 300.0;
                    }
                    ws -= sb_d * 220.0;
                }
                if o.cls == CLASS_SUPPLY || o.cls == CLASS_BAND {
                    // Pull healers/bands toward nearest wounded or low-morale ally (for +12 EXP/turn heals & carries!)
                    if let Some((ax, ay)) = actors
                        .iter()
                        .copied()
                        .filter(|&aslot| {
                            if aslot == slot {
                                return false;
                            }
                            let au = &cur_sim.units[aslot as usize];
                            let ao = cur_sim.officer_of(aslot);
                            if o.cls == CLASS_SUPPLY {
                                ao.hp < max_hp(ao)
                            } else {
                                au.morale < 100 || (au.mp as u16) < crate::engine::rules::max_mp(ao)
                            }
                        })
                        .map(|aslot| (cur_sim.units[aslot as usize].x as usize, cur_sim.units[aslot as usize].y as usize))
                        .min_by_key(|&(ax, ay)| manhattan(tx, ty, ax, ay))
                    {
                        let d_ally = manhattan(tx, ty, ax, ay) as f32;
                        ws += 1_800.0 - d_ally * 280.0;
                    }
                }
                // Pull healthy non-duelist toward a higher-level HOLD/on_rec boss when carrying a ranged book or when sandbag HP is already spent!
                let has_off_book = o.items.iter().any(|&id| (0x22..=0x2a).contains(&id));
                let sb_budget_low = sb_on_rec && rem_hp[sb as usize] <= 140;
                if boss_farmable
                    && !is_ending_duelist
                    && ((has_off_book && hp_r >= 0.75) || (!vip && (!sb_on_rec || sb_budget_low || hp_r >= 0.84)))
                {
                    if let Some((bs, _, _, _, _)) = boss_guard {
                        let bo = cur_sim.officer_of(bs);
                        if bo.level >= sbo.level + 2 {
                            if let Some(ref bm) = boss_maps[mt] {
                                let bd = bm[idx].min(60) as f32;
                                let pull_base = if has_off_book || sb_budget_low { 2_600.0 } else { 1_200.0 };
                                ws += pull_base - bd * 210.0;
                            }
                        }
                    }
                }
                ws
            } + bed_vacate_pen;
            if tx == u.x as usize && ty == u.y as usize && rec_heals_net && hp_r < (if hard_hold_target { 0.94 } else { 0.85 }) && !on_sb_rec {
                wait_sc += 250.0;
            }
            if ctx.total_team_hp_items > 0
                && !on_sb_rec
                && !blocks_sb_path
                && total_inc <= (o.hp as i32 * 25) / 100
            {
                let mut best_tr_d = 99usize;
                for tr in &inp.treasures {
                    if !tr.is_switch && (tr.who_officer == 0xffff || tr.who_officer == u.officer) {
                        let d_tr = manhattan(tx, ty, tr.x as usize, tr.y as usize);
                        if d_tr < best_tr_d {
                            best_tr_d = d_tr;
                        }
                    }
                }
                if best_tr_d == 0 {
                    wait_sc += 4_800.0;
                } else if best_tr_d <= 12 && !is_wounded && !duelist_stage_near_boss && rem_left > stop_buf + 4 && total_inc == 0 {
                    wait_sc += (1_800.0 - (best_tr_d as f32) * 140.0).max(0.0);
                }
            }
            if wait_sc > best_sc {
                best_sc = wait_sc;
                best_act = Some(DirectAction {
                    slot,
                    dest_x: tx as u8,
                    dest_y: ty as u8,
                    kind: DirectKind::Wait,
                    id: 0,
                    target: NONE,
                });
            }

            // Option A2: Legal Healing Items (콩/보리/쌀) during Phase B — ONLY when no free recovery villages exist or abundant items!
            if rem_left >= 5 && !on_sb_rec && !blocks_sb_path && (rec_pool.is_empty() || ctx.total_team_hp_items > 8) {
                let my_mp_f = (move_points(o, &st.items) as f32).max(2.0);
                let mut seen_hi = [false; 256];
                for idx_i in 0..8usize {
                    let id = o.items[idx_i];
                    if id == NONE || seen_hi[id as usize] {
                        continue;
                    }
                    let Some(spec) = healing_item_spec(id) else {
                        continue;
                    };
                    seen_hi[id as usize] = true;
                    if spec.area || (spec.kind & 1) == 0 {
                        continue;
                    }
                    let mut na = units_in_range_into(st, &cur_sim, slot, spec.range_shape, tx, ty, true, None, &mut range_buf);
                    if na < range_buf.len() && !range_buf[..na].contains(&slot) {
                        range_buf[na] = slot;
                        na += 1;
                    }
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let self_use = aslot == slot;
                        if !self_use {
                            continue;
                        }
                        let au = &cur_sim.units[aslot as usize];
                        let ao = cur_sim.officer_of(aslot);
                        if !heal_useful(spec.kind, ao, au.morale, (au.flags & unit_flag::CONFUSED) != 0) {
                            continue;
                        }
                        let a_mhp = max_hp(ao).max(1) as i32;
                        let far_rec = rec_pool.is_empty() || rec_d > my_mp_f + 3.0;
                        let emerg = total_inc > 0 && (o.hp as i32) - total_inc < margin + 35;
                        let need_sustain = !rec_heals_net
                            && (emerg || (far_rec && hp_r < 0.44))
                            && ((o.hp as i32) + spec.base_hp as i32).min(mh) - total_inc >= margin;
                        if !need_sustain {
                            continue;
                        }
                        let missing = (a_mhp - ao.hp as i32).max(0) as f32;
                        let sc_hi = 7_500.0 + missing * 7.5 - (total_inc as f32) * 3.0;
                        if sc_hi > best_sc {
                            best_sc = sc_hi;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Item,
                                id: idx_i as u8,
                                target: aslot,
                            });
                        }
                    }
                }
            }

            let zero_dmg_poke_ok = total_inc == 0 && (sb_is_archer || sb_confused) && !is_crit_wounded;
            if is_wounded && !rec_heals_net && !zero_dmg_poke_ok {
                continue;
            }
            if on_sb_rec || blocks_sb_path {
                continue;
            }

            // Option B: 0-damage EXP tactics (#15..#35) & safe ranged offensive tactics (#0/#5)
            let is_unmaxed_farm = o.level < 99 && inp.exp_weights[slot as usize] > 0.0;
            // Infinite-MP Band-pod attraction: casters snap orthogonally next to a Band (+360),
            // and Bands snap orthogonally next to unmaxed MP casters (+320 each, cap 4) so MP never runs dry!
            let band_pod_bonus: f32 = if o.cls == CLASS_BAND {
                let mut adj_casters = 0i32;
                for &os in &ctx.tracked_ours {
                    if os == slot {
                        continue;
                    }
                    let ou = &cur_sim.units[os as usize];
                    if ou.status != status::FIELD {
                        continue;
                    }
                    let oo = cur_sim.officer_of(os);
                    if oo.level < 99
                        && inp.exp_weights[os as usize] > 0.0
                        && crate::engine::rules::max_mp(oo) >= 8
                        && manhattan(tx, ty, ou.x as usize, ou.y as usize) == 1
                    {
                        adj_casters += 1;
                    }
                }
                (adj_casters.min(4) as f32) * 320.0
            } else if is_unmaxed_farm && crate::engine::rules::max_mp(o) >= 8 {
                let adj_band = ctx.tracked_ours.iter().any(|&bs| {
                    bs != slot
                        && cur_sim.units[bs as usize].status == status::FIELD
                        && cur_sim.officer_of(bs).cls == CLASS_BAND
                        && manhattan(tx, ty, cur_sim.units[bs as usize].x as usize, cur_sim.units[bs as usize].y as usize) == 1
                });
                if adj_band { 360.0 } else { 0.0 }
            } else {
                0.0
            };
            for ci in 0..castable_len {
                let tid = castable[ci];
                let p = TACTIC_POWER[tid as usize];
                if (15..=20).contains(&tid) {
                    if !is_unmaxed_farm && tid >= 18 {
                        continue;
                    }
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        let eu = &cur_sim.units[es as usize];
                        let is_clean_zombie = eu.morale == 0 && (eu.flags & unit_flag::CONFUSED) == 0;
                        if tid >= 18 && !is_clean_zombie && rem_mor[es as usize] <= 26 {
                            continue; // Never morale-rout non-zombie sandbag with #18!
                        }
                        if tid <= 17 && (is_clean_zombie || rem_mor[es as usize] <= 8) {
                            continue; // Never confuse a Clean Zombie (morale==0 && Confused => instant rout!)
                        }
                        // When a Band/Supply/Sorcerer battery is present, avoid unnecessary #15 Confuse on a safe
                        // sandbag so it keeps scratching our tank for 4-MP #21 / 6-MP #24 (+12 EXP) heals; on early
                        // Ch0-Ch1 maps without supports, preserve the +600 confuse safety bonus!
                        let has_support_battery = ctx.has_band_unit
                            || ctx.tracked_ours.iter().any(|&os| {
                                cur_sim.units[os as usize].status == status::FIELD
                                    && matches!(cur_sim.officer_of(os).cls, CLASS_BAND | CLASS_SUPPLY | CLASS_SORCERER)
                            });
                        let confuse_adj = if es == sb && tid <= 17 && !sb_confused {
                            if has_support_battery && total_inc == 0 { -220.0 } else if !has_support_battery { 600.0 } else { 0.0 }
                        } else {
                            0.0
                        };
                        let sc_t = 12_800.0
                            + band_pod_bonus
                            + (if is_clean_zombie && tid >= 18 { 420.0 } else { 0.0 })
                            + confuse_adj
                            + (if is_rec { 450.0 } else { 0.0 })
                            - (total_inc as f32) * 3.0;
                        if sc_t > best_sc {
                            best_sc = sc_t;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Tactic,
                                id: tid,
                                target: es,
                            });
                        }
                    }
                } else if (21..=29).contains(&tid) {
                    let mut na = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, true, None, &mut range_buf);
                    if na < range_buf.len() && !range_buf[..na].contains(&slot) {
                        range_buf[na] = slot;
                        na += 1;
                    }
                    for ai in 0..na {
                        let aslot = range_buf[ai];
                        let au = &cur_sim.units[aslot as usize];
                        let ao = cur_sim.officer_of(aslot);
                        let valid = if tid <= 23 {
                            au.morale < 100 || (au.flags & unit_flag::CONFUSED) != 0
                        } else if tid <= 26 {
                            ao.hp < max_hp(ao)
                        } else {
                            ao.hp < max_hp(ao) || au.morale < 100 || (au.flags & unit_flag::CONFUSED) != 0
                        };
                        if valid {
                            let is_urgent_heal = ao.hp * 10 < max_hp(ao) * 7 || (au.flags & unit_flag::CONFUSED) != 0;
                            if !is_unmaxed_farm && !is_urgent_heal {
                                continue;
                            }
                            let is_band_or_sup = o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY;
                            let heal_prio = if (24..=26).contains(&tid) {
                                ((max_hp(ao).saturating_sub(ao.hp)) as f32) * 0.8 + inp.exp_weights[aslot as usize] * 120.0
                            } else {
                                0.0
                            };
                            let base_sc = if is_band_or_sup { 13_400.0 } else { 12_700.0 };
                            let sc_t = base_sc + band_pod_bonus + heal_prio + (if is_rec { 450.0 } else { 0.0 })
                                - (TACTIC_MP[tid as usize] as f32) * 35.0
                                - (total_inc as f32) * 3.0;
                            if sc_t > best_sc {
                                best_sc = sc_t;
                                best_act = Some(DirectAction {
                                    slot,
                                    dest_x: tx as u8,
                                    dest_y: ty as u8,
                                    kind: DirectKind::Tactic,
                                    id: tid,
                                    target: aslot,
                                });
                            }
                        }
                    }
                } else if (30..=35).contains(&tid) {
                    let sub = (tid - 30) % 3;
                    if sub > 0 || !is_unmaxed_farm {
                        continue; // Conservation of MP: never waste 24-40 MP upgraded AoE (#31/#32/#34/#35) in SafeFarm!
                    }
                    let na = units_in_range_into(st, &cur_sim, slot, sub | 0x80, tx, ty, true, None, &mut range_buf);
                    if na > 0 {
                        let sc_t = 12_400.0 + band_pod_bonus + (if is_rec { 450.0 } else { 0.0 })
                            - (TACTIC_MP[tid as usize] as f32) * 20.0
                            - (total_inc as f32) * 3.0;
                        if sc_t > best_sc {
                            best_sc = sc_t;
                            best_act = Some(DirectAction {
                                slot,
                                dest_x: tx as u8,
                                dest_y: ty as u8,
                                kind: DirectKind::Tactic,
                                id: tid,
                                target: NONE,
                            });
                        }
                    }
                } else if tid <= 14 && TACTIC_MP[tid as usize] <= 6 {
                    let elem = tid / 5;
                    if elem == 0 && WEATHER_TYPE[(cur_sim.weather as usize).min(5)] == RAIN {
                        continue;
                    }
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        if es == sb && sb_wants_rec {
                            continue;
                        }
                        let eu = &cur_sim.units[es as usize];
                        let eo = cur_sim.officer_of(es);
                        let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                        if !tactic_terrain_ok(elem, eterr) {
                            continue;
                        }
                        let max_d = est_tactic_damage(o, eo, tid, eterr, cur_sim.weather, true);
                        let min_left = if is_protected_defect_target(inp, &cur_sim, es, rem_left) {
                            240
                        } else if es == ctx.boss_slot && !inp.rout_victory_only {
                            90
                        } else {
                            35
                        };
                        if rem_hp[es as usize] > max_d + min_left && rem_mor[es as usize] > 10 {
                            let exp_e = combat_exp(true, o.level, eo.level, false, es) as f32;
                            let sc_t = 9_600.0 + exp_e * 200.0 + (if is_rec { 450.0 } else { 0.0 }) - (total_inc as f32) * 3.0;
                            if sc_t > best_sc {
                                best_sc = sc_t;
                                best_act = Some(DirectAction {
                                    slot,
                                    dest_x: tx as u8,
                                    dest_y: ty as u8,
                                    kind: DirectKind::Tactic,
                                    id: tid,
                                    target: es,
                                });
                            }
                        }
                    }
                }
            }

            // Option B2: Legal Offensive Tactic Books (초열서/소용돌이서/낙석서/화룡서) — zero-counter high-level sandbag/boss EXP!
            {
                let mut seen_bk = [false; 256];
                for idx_i in 0..8usize {
                    let id = o.items[idx_i];
                    if !(0x22..=0x2a).contains(&id) || seen_bk[id as usize] {
                        continue;
                    }
                    seen_bk[id as usize] = true;
                    let elem = 2 - (id - 0x22) / 3;
                    let p = (id - 0x22) % 3;
                    if elem == 0 && WEATHER_TYPE[(cur_sim.weather as usize).min(5)] == RAIN {
                        continue;
                    }
                    let nf = units_in_range_into(st, &cur_sim, slot, p | 0x80, tx, ty, false, None, &mut range_buf);
                    for fi in 0..nf {
                        let es = range_buf[fi];
                        if es == sb && sb_wants_rec {
                            continue;
                        }
                        if es != sb && !boss_farmable {
                            continue;
                        }
                        let eu = &cur_sim.units[es as usize];
                        let eo = cur_sim.officer_of(es);
                        let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                        if !tactic_terrain_ok(elem, eterr) {
                            continue;
                        }
                        let max_d = est_book_damage(o, eo, elem, p, eterr, cur_sim.weather, true);
                        let min_left = if is_protected_defect_target(inp, &cur_sim, es, rem_left) {
                            240
                        } else if es == ctx.boss_slot && !inp.rout_victory_only {
                            95
                        } else {
                            40
                        };
                        if rem_hp[es as usize] > max_d + min_left && rem_mor[es as usize] > 10 {
                            let exp_e = combat_exp(true, o.level, eo.level, false, es) as f32;
                            let sc_bk = 9_700.0 + exp_e * 210.0 + (if is_rec { 450.0 } else { 0.0 }) - (total_inc as f32) * 3.0;
                            if sc_bk > best_sc {
                                best_sc = sc_bk;
                                best_act = Some(DirectAction {
                                    slot,
                                    dest_x: tx as u8,
                                    dest_y: ty as u8,
                                    kind: DirectKind::Item,
                                    id: idx_i as u8,
                                    target: es,
                                });
                            }
                        }
                    }
                }
            }

            // Option C: Exact Deterministic Non-Lethal Physical Poke (on `sb` OR safe `HOLD`/`on_rec` boss!)
            if atk_range != NONE && o.cls != CLASS_BAND && o.cls != CLASS_SUPPLY {
                let nf = units_in_range_into(st, &cur_sim, slot, atk_range, tx, ty, false, None, &mut range_buf);
                for fi in 0..nf {
                    let es = range_buf[fi];
                    if es == sb && sb_wants_rec {
                        continue;
                    }
                    if es != sb && !boss_farmable {
                        continue;
                    }
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let rh = rem_hp[es as usize];
                    let rm = rem_mor[es as usize];
                    let dmg = physical_damage(
                        atk,
                        defence_power(eo, eu.morale, &st.items),
                        o.cls,
                        eo.cls,
                        cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                        rh.max(1) as u16,
                        false,
                    ) as i32;
                    let es_on_rec = on_recovery_terrain_sim(st, &cur_sim, eu.x as usize, eu.y as usize);
                    let prot_def = is_protected_defect_target(inp, &cur_sim, es, rem_left);
                    let eo_mhp_i = max_hp(eo).max(1) as i32;
                    let my_counter_to_es = if es == sb
                        && !sb_is_archer
                        && !sb_confused
                        && my_at == 0
                        && manhattan(tx, ty, eu.x as usize, eu.y as usize) == 1
                        && CLASS_ATTACK_TYPE[eo.cls as usize] == 0
                    {
                        physical_damage(
                            atk,
                            defence_power(eo, eu.morale, &st.items),
                            o.cls,
                            eo.cls,
                            cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                            rh.max(1) as u16,
                            true,
                        ) as i32
                    } else {
                        0
                    };
                    let mut min_left = if prot_def {
                        240
                    } else if es == ctx.boss_slot && !inp.rout_victory_only {
                        90
                    } else if es_on_rec {
                        18
                    } else {
                        30
                    };
                    // Never drop an adjacent live melee sandbag into our own enemy-phase counterattack kill range!
                    if my_counter_to_es > 0 && dmg + my_counter_to_es + 35 < eo_mhp_i {
                        min_left = min_left.max(my_counter_to_es + 35);
                    }
                    let m_loss = morale_loss(1, dmg as u16, rh.max(1) as u16, eo.level, rm.max(1) as u8) as i32;
                    let crit_kills_protected = (prot_def || (es == ctx.boss_slot && !inp.rout_victory_only))
                        && (dmg * 3 / 2) + 12 >= rh;
                    if dmg <= 0 || rh <= dmg + min_left || crit_kills_protected || rm <= m_loss + 6 {
                        continue;
                    }
                    // Reserve sandbag HP for nearby healthy higher-weight carries who have NOT yet acted this turn!
                    if es == sb && sb_on_rec {
                        let eo_mhp = max_hp(eo) as i32;
                        let my_ew = inp.exp_weights[slot as usize];
                        let blocks_carry = actors[bi_idx + 1..].iter().any(|&cs| {
                            if cs == slot || inp.exp_weights[cs as usize] <= my_ew * 1.15 {
                                return false;
                            }
                            let cu = &cur_sim.units[cs as usize];
                            let co = cur_sim.officer_of(cs);
                            if co.level >= 99
                                || CLASS_RANGE[co.cls as usize] == NONE
                                || co.cls == CLASS_BAND
                                || co.cls == CLASS_SUPPLY
                                || (co.hp as i32) * 100 < (max_hp(co).max(1) as i32) * 62
                            {
                                return false;
                            }
                            let c_mp = move_points(co, &st.items) as usize;
                            if manhattan(cu.x as usize, cu.y as usize, eu.x as usize, eu.y as usize) > c_mp + 4 {
                                return false;
                            }
                            let c_dmg = physical_damage(
                                attack_power(co, cu.morale, &st.items),
                                defence_power(eo, eu.morale, &st.items),
                                co.cls,
                                eo.cls,
                                cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                                eo_mhp.max(1) as u16,
                                false,
                            ) as i32;
                            c_dmg > 0 && c_dmg + min_left < eo_mhp && (rh - dmg) <= c_dmg + min_left
                        });
                        if blocks_carry {
                            continue;
                        }
                    }
                    let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
                    let e_zero_cnt = e_at != 0 || eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17;
                    let counter_dmg = if !my_can_be_countered || e_zero_cnt || (eu.flags & unit_flag::CONFUSED) != 0 {
                        0
                    } else {
                        physical_damage(
                            attack_power(eo, eu.morale, &st.items),
                            defence_power(o, u.morale, &st.items),
                            eo.cls,
                            o.cls,
                            cur_sim.terrain_idx(st, idx),
                            o.hp,
                            true,
                        ) as i32
                    };
                    let total_take = counter_dmg + total_inc + if vip && !rec_heals_net { fast_inc } else { 0 };
                    let solo_hold_rec_poke = !rec_pool.is_empty()
                        && eu.mode == ai_mode::HOLD
                        && total_inc > 0
                        && (alive_enemies.len() == 1 || total_inc <= (counter_dmg * 3) / 2 + 25);
                    let min_surv_hp = if solo_hold_rec_poke {
                        if vip { (mh * 34) / 100 } else { (mh * 28) / 100 }
                    } else if vip {
                        (mh * 46) / 100
                    } else {
                        (mh * 32) / 100
                    };
                    if (o.hp as i32) - total_take < min_surv_hp.max(margin) {
                        continue;
                    }
                    let exp_e = combat_exp(true, o.level, eo.level, false, es) as f32;
                    let sc_a = 8_000.0
                        + exp_e * 240.0
                        + (if is_rec { 850.0 } else { 0.0 })
                        - (total_take as f32) * (if vip { 3.2 } else { 1.8 });
                    if sc_a > best_sc {
                        best_sc = sc_a;
                        best_act = Some(DirectAction {
                            slot,
                            dest_x: tx as u8,
                            dest_y: ty as u8,
                            kind: DirectKind::Attack,
                            id: 0,
                            target: es,
                        });
                    }
                }
            }
        }

        if let Some(act) = best_act.or(fallback_act) {
            if act.kind == DirectKind::Attack && act.target != NONE {
                let es = act.target;
                let eu = &cur_sim.units[es as usize];
                let eo = cur_sim.officer_of(es);
                let rh = rem_hp[es as usize];
                let dmg = physical_damage(
                    atk,
                    defence_power(eo, eu.morale, &st.items),
                    o.cls,
                    eo.cls,
                    cur_sim.terrain_at(st, eu.x as usize, eu.y as usize),
                    rh.max(1) as u16,
                    false,
                ) as i32;
                let m_loss = morale_loss(1, dmg as u16, rh.max(1) as u16, eo.level, rem_mor[es as usize].max(1) as u8) as i32;
                rem_hp[es as usize] = (rem_hp[es as usize] - dmg).max(0);
                rem_mor[es as usize] = (rem_mor[es as usize] - m_loss).max(0);
                // Propagate exact counterattack HP/morale scratch onto `slot` in `cur_sim` when a Band/Supply/Sorcerer
                // battery is present so subsequent 4-MP #21 (+12 EXP) & 6-MP #24 (+12 EXP) heals unlock same-turn!
                let has_support_battery = ctx.has_band_unit
                    || ctx.tracked_ours.iter().any(|&os| {
                        cur_sim.units[os as usize].status == status::FIELD
                            && matches!(cur_sim.officer_of(os).cls, CLASS_BAND | CLASS_SUPPLY | CLASS_SORCERER)
                    });
                let e_at = CLASS_ATTACK_TYPE[eo.cls as usize];
                let e_zero_cnt = e_at != 0 || eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17;
                if has_support_battery
                    && rem_hp[es as usize] > 0
                    && my_can_be_countered
                    && !e_zero_cnt
                    && (eu.flags & unit_flag::CONFUSED) == 0
                {
                    let cnt_d = physical_damage(
                        attack_power(eo, eu.morale, &st.items),
                        defence_power(o, u.morale, &st.items),
                        eo.cls,
                        o.cls,
                        cur_sim.terrain_at(st, act.dest_x as usize, act.dest_y as usize),
                        o.hp,
                        true,
                    );
                    if cnt_d > 0 {
                        let cnt_m = morale_loss(1, cnt_d, o.hp.max(1), o.level, u.morale);
                        let new_hp = o.hp.saturating_sub(cnt_d).max(1);
                        cur_sim.officer_of_mut(slot).hp = new_hp;
                        cur_sim.units[slot as usize].morale = cur_sim.units[slot as usize].morale.saturating_sub(cnt_m);
                    }
                }
            } else if act.kind == DirectKind::Tactic && act.target != NONE {
                let es = act.target;
                if act.id <= 14 {
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                    let max_d = est_tactic_damage(o, eo, act.id, eterr, cur_sim.weather, true);
                    rem_hp[es as usize] = (rem_hp[es as usize] - max_d).max(0);
                    rem_mor[es as usize] = (rem_mor[es as usize] - (max_d / 100).max(1)).max(0);
                } else if (18..=20).contains(&act.id) {
                    rem_mor[es as usize] = (rem_mor[es as usize] - 18).max(0);
                } else if (21..=29).contains(&act.id) && (es as usize) < PLAYER_SLOTS {
                    // Reflect conservative heal in cur_sim so two healers don't double-target an already-topped ally!
                    let p = TACTIC_POWER[act.id as usize] as u16;
                    if act.id <= 23 || act.id >= 27 {
                        let m_gain = ((p + 2) * 15).min(100) as u8;
                        cur_sim.units[es as usize].morale = cur_sim.units[es as usize].morale.saturating_add(m_gain).min(100);
                        cur_sim.units[es as usize].flags &= !unit_flag::CONFUSED;
                    }
                    if act.id >= 24 {
                        let amh = max_hp(cur_sim.officer_of(es));
                        let hp_gain = (amh / 3).max(200);
                        let ao = cur_sim.officer_of_mut(es);
                        ao.hp = ao.hp.saturating_add(hp_gain).min(amh);
                    }
                }
            } else if act.kind == DirectKind::Item && act.target != NONE && act.id < 8 {
                let item_id = o.items[act.id as usize];
                if (0x22..=0x2a).contains(&item_id) {
                    let es = act.target;
                    let eu = &cur_sim.units[es as usize];
                    let eo = cur_sim.officer_of(es);
                    let elem = 2 - (item_id - 0x22) / 3;
                    let p = (item_id - 0x22) % 3;
                    let eterr = cur_sim.terrain_at(st, eu.x as usize, eu.y as usize);
                    let max_d = est_tactic_damage(o, eo, elem * 5 + p, eterr, cur_sim.weather, true);
                    rem_hp[es as usize] = (rem_hp[es as usize] - max_d).max(0);
                    rem_mor[es as usize] = (rem_mor[es as usize] - (max_d / 100).max(1)).max(0);
                } else if let Some(spec) = healing_item_spec(item_id) {
                    if (spec.kind & 1) != 0 && (act.target as usize) < PLAYER_SLOTS {
                        let amh = max_hp(cur_sim.officer_of(act.target));
                        let ao = cur_sim.officer_of_mut(act.target);
                        ao.hp = ao.hp.saturating_add(spec.base_hp).min(amh);
                    }
                }
            }
            if on_recovery_terrain_sim(st, &cur_sim, act.dest_x as usize, act.dest_y as usize) {
                tank_assigned = true;
            }
            let ox = cur_sim.units[slot as usize].x as usize;
            let oy = cur_sim.units[slot as usize].y as usize;
            let nx = act.dest_x as usize;
            let ny = act.dest_y as usize;
            if ox != nx || oy != ny {
                cur_sim.unit_at[oy * st.width + ox] = NONE;
                cur_sim.unit_at[ny * st.width + nx] = slot;
                cur_sim.units[slot as usize].x = act.dest_x;
                cur_sim.units[slot as usize].y = act.dest_y;
            }
            reserved_cells.push((nx, ny));
            raw_actions.push(act);
        }
    }

    resolve_execution_order(st, sim, &raw_actions).unwrap_or(raw_actions)
}

/// Phase-B wrapper kept for `SafeFarm` dispatch when `non_sb_foes == 0` on early recovery-tile maps.
pub fn generate_early_rec_farm_plan(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    _sc_buf: &mut AiScratch,
) -> Option<Vec<DirectAction>> {
    if ctx.all_rec_coords.is_empty() {
        return None;
    }
    let plan = generate_rec_shuttle_turn(inp, sim, ctx, ctx.rem_turns, true);
    if plan.is_empty() { None } else { Some(plan) }
}
