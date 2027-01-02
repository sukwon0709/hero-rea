//! Battle context, fast Dijkstra pathfinding, threat maps, execution-order legality,
//! and hard-gated 3-mode strategic separation (ESCAPE / SAFE_FARM / COMBAT).

use crate::engine::ai::on_recovery_terrain;
use crate::engine::combat::healing_item_spec;
use crate::engine::hex::*;
use crate::engine::rules::*;
use crate::engine::types::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PhaseKind {
    Combat = 0,
    Finish = 1,
    Farm = 2,
    Escape = 3,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MacroDirective {
    Combat = 0,
    BossRush = 1,
    Escape = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PolicyStyle {
    Phalanx = 0,
    Assault = 1,
    BaitSafe = 2,
    BossStrike = 3,
    SafeFarm = 4,
    Escape = 5,
    RegroupHeal = 6,
    ChokeHold = 7,
    RegroupVip = 8,
    SpecialWin = 9,
    SurviveHold = 10,
}

#[derive(Clone, Debug)]
pub struct DuelInfo {
    pub ally_slot: u8,
    pub enemy_slot: u8,
    pub ends_battle: bool,
    pub is_defect: bool,
    pub is_map_unlock: bool,
    pub gives_duel_exp: bool,
    pub priority: bool,
    pub map_chips: Vec<(u8, u8, u8)>,
    pub routs_slots: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct TreasureInfo {
    pub x: u8,
    pub y: u8,
    pub who_officer: u16, // 0xffff = anyone
    pub is_switch: bool,
    pub is_victory_switch: bool,
    pub map_chips: Vec<(u8, u8, u8)>, // (x, y, new_terrain) when MAP_CHIP switch fires
    pub spawn_count: u8,
    pub spawn_coords: Vec<(u8, u8)>,
    pub spawn_slots: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct WakeupAction {
    pub slot: u8,
    pub mode: u8,
    pub tx: u8,
    pub ty: u8,
    pub target_slot: u8,
}

#[derive(Clone, Copy, Debug)]
pub struct NpcExit {
    pub slot: u8,
    pub x1: u8,
    pub y1: u8,
    pub x2: u8,
    pub y2: u8,
}

#[derive(Clone, Debug)]
pub struct AmbushInfo {
    pub x1: u8,
    pub y1: u8,
    pub x2: u8,
    pub y2: u8,
    pub officer: u16, // 0xffff = any
    pub spawn_count: u8,
    pub spawn_coords: Vec<(u8, u8)>,
    pub spawn_slots: Vec<u8>,
    pub wakeups: Vec<WakeupAction>,
    pub effect_flags: u8,
}

#[derive(Clone, Debug)]
pub struct ReinInfo {
    pub turn: u8,
    pub spawn_count: u8,
    pub spawn_coords: Vec<(u8, u8)>,
    pub spawn_slots: Vec<u8>,
    pub wakeups: Vec<WakeupAction>,
    pub effect_flags: u8,
}

/// Structured Strategic Directive injected from the LLM General (or default strategic controller)
/// directly into Rust's Coordinate Ascent, candidate generator, and 50-turn playout evaluator.
#[derive(Clone, Copy, Debug)]
pub struct LlmDirective {
    pub active: bool,
    pub phase: u8,                // 0=CLEAR_THREATS, 1=HERD_SANDBAG, 2=FARM_CLOCK, 3=CLOSEOUT
    pub win_method: u8,           // 0=auto, 1=exit, 2=duel, 3=boss, 4=rout
    pub flags: u8,                // bit0=forbid_early_end, bit1=allow_ambush, bit2=collect_treasures, bit3=save_consumables
    pub closeout_turn: u16,       // 1-indexed turn to enter CLOSEOUT
    pub sandbag_slot: u8,         // 0xff = none
    pub sandbag_rec_x: u8,        // 0xff = none
    pub sandbag_rec_y: u8,        // 0xff = none
    pub duel_actor_slot: u8,      // 0xff = none
    pub duel_target_slot: u8,     // 0xff = none
    pub advance_anchor_x: u8,     // 0xff = none
    pub advance_anchor_y: u8,     // 0xff = none
    pub focus_mask: u32,          // bit (es - PLAYER_SLOTS) for enemy slots 15..44
    pub keep_alive_mask: u32,     // bit (es - PLAYER_SLOTS) for enemy slots 15..44
    pub kill_prio_rank: [u8; PLAYER_SLOTS], // 0=top Lv.99 finisher .. 14=lowest, 0xff=unspecified
}

impl Default for LlmDirective {
    fn default() -> Self {
        Self {
            active: false,
            phase: 0,
            win_method: 0,
            flags: 0,
            closeout_turn: 0,
            sandbag_slot: NONE,
            sandbag_rec_x: NONE,
            sandbag_rec_y: NONE,
            duel_actor_slot: NONE,
            duel_target_slot: NONE,
            advance_anchor_x: NONE,
            advance_anchor_y: NONE,
            focus_mask: 0,
            keep_alive_mask: 0,
            kill_prio_rank: [NONE; PLAYER_SLOTS],
        }
    }
}

impl LlmDirective {
    #[inline]
    pub fn is_focus(&self, es: u8) -> bool {
        self.active
            && (es as usize) >= PLAYER_SLOTS
            && (es as usize) < UNIT_SLOTS
            && ((self.focus_mask >> ((es as usize) - PLAYER_SLOTS)) & 1) != 0
    }

    #[inline]
    pub fn is_keep_alive(&self, es: u8) -> bool {
        self.active
            && (es as usize) >= PLAYER_SLOTS
            && (es as usize) < UNIT_SLOTS
            && ((self.keep_alive_mask >> ((es as usize) - PLAYER_SLOTS)) & 1) != 0
    }

    #[inline]
    pub fn forbid_early_end(&self) -> bool {
        self.active && (self.flags & 1) != 0
    }

    #[inline]
    pub fn allow_ambush(&self) -> bool {
        self.active && (self.flags & 2) != 0
    }

    #[inline]
    pub fn collect_treasures(&self) -> bool {
        self.active && (self.flags & 4) != 0
    }

    #[inline]
    pub fn save_consumables(&self) -> bool {
        self.active && (self.flags & 8) != 0
    }

    #[inline]
    pub fn is_closeout(&self, turn_1based: u16) -> bool {
        self.active && (self.phase == 3 || (self.closeout_turn > 0 && turn_1based >= self.closeout_turn))
    }

    #[inline]
    pub fn first_alive_focus(&self, sim: &SimState) -> u8 {
        if !self.active || self.focus_mask == 0 {
            return NONE;
        }
        for es in PLAYER_SLOTS..UNIT_SLOTS {
            if ((self.focus_mask >> (es - PLAYER_SLOTS)) & 1) != 0 && sim.units[es].status == status::FIELD {
                return es as u8;
            }
        }
        NONE
    }
}

/// Complete turn input passed across the binary WASM/native boundary.
#[derive(Clone, Debug)]
pub struct PlannerInput {
    pub map_id: u16,
    pub turn: u16,        // 0-based
    pub turn_limit: u16,
    pub leader_slot: u8,
    pub boss_slot: u8,
    pub preferred_victory: u8, // 0 = auto, 1 = exit, 2 = combat
    pub rout_victory_only: bool,
    pub any_ally_exit: bool,
    pub exit_actor_mask: u16,
    pub has_multiple_victory: bool,
    pub allow_farm_now: bool,
    pub exit_bonus_exp: u16,
    pub combat_bonus_exp: u16,
    pub survive_victory_turn: u8, // 1-based auto-victory turn (0 = none)
    pub npc_exits: Vec<NpcExit>,
    pub vip_officer_ids: Vec<u16>,
    pub escape_coords: Vec<(u8, u8)>,
    pub duels: Vec<DuelInfo>,
    pub treasures: Vec<TreasureInfo>,
    pub ambushes: Vec<AmbushInfo>,
    pub turn_reinforcements: Vec<ReinInfo>,
    pub exp_weights: [f32; PLAYER_SLOTS],
    pub directive: LlmDirective,
    pub st: StaticData,
    pub sim: SimState,
}

#[derive(Clone, Debug)]
pub struct PlannerOutput {
    pub actions: Vec<DirectAction>,
    pub phase: PhaseKind,
    pub macro_dir: MacroDirective,
    pub style: PolicyStyle,
    pub sandbag_slot: u8,
    pub expected_exp: i32,
    pub win_rate_pct: u8,
    pub sims_run: u32,
}

#[inline]
pub fn manhattan(ax: usize, ay: usize, bx: usize, by: usize) -> usize {
    ax.abs_diff(bx) + ay.abs_diff(by)
}

#[inline]
pub fn get_actable_ours(st: &StaticData, sim: &SimState) -> Vec<u8> {
    let mut out = Vec::with_capacity(PLAYER_SLOTS);
    for s in 0..PLAYER_SLOTS {
        if st.is_controllable(s as u8)
            && sim.units[s].status == status::FIELD
            && (sim.units[s].flags & (unit_flag::ACTED | unit_flag::CONFUSED | unit_flag::SCRIPTED)) == 0
        {
            out.push(s as u8);
        }
    }
    out
}

#[inline]
pub fn get_alive_ours(st: &StaticData, sim: &SimState) -> Vec<u8> {
    let mut out = Vec::with_capacity(PLAYER_SLOTS);
    for s in 0..PLAYER_SLOTS {
        if st.is_controllable(s as u8) && sim.units[s].status == status::FIELD {
            out.push(s as u8);
        }
    }
    out
}

#[inline]
pub fn get_alive_enemies(sim: &SimState) -> Vec<u8> {
    let mut out = Vec::with_capacity(30);
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if sim.units[s].status == status::FIELD {
            out.push(s as u8);
        }
    }
    out
}

/// Fast bucketed Dijkstra distance map from `goals` for `move_type` (static terrain).
pub fn distance_map_to(
    st: &StaticData,
    goals: &[(usize, usize)],
    move_type: usize,
    ignore_impassable: bool,
    extra_cost: Option<&[u8]>,
) -> Vec<u16> {
    distance_map_to_with_overrides(st, &[], goals, move_type, ignore_impassable, extra_cost)
}

#[inline]
fn terrain_with_ov(st: &StaticData, overrides: &[(u16, u8)], idx: usize) -> u8 {
    if !overrides.is_empty() {
        for &(ti, tv) in overrides {
            if ti as usize == idx {
                return tv;
            }
        }
    }
    st.terrain[idx]
}

/// Fast bucketed Dijkstra distance map honoring dynamic MAP_CHIP `overrides` (opened gates/drawbridges).
pub fn distance_map_to_with_overrides(
    st: &StaticData,
    overrides: &[(u16, u8)],
    goals: &[(usize, usize)],
    move_type: usize,
    ignore_impassable: bool,
    extra_cost: Option<&[u8]>,
) -> Vec<u16> {
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let mut dist = vec![0xffffu16; n];
    if goals.is_empty() {
        return dist;
    }
    let mut buckets: [Vec<usize>; 64] = core::array::from_fn(|_| Vec::new());
    let mut active = 0usize;
    for &(gx, gy) in goals {
        if gx < w && gy < h {
            let idx = gy * w + gx;
            if dist[idx] > 0 {
                dist[idx] = 0;
                buckets[0].push(idx);
                active += 1;
            }
        }
    }
    let mut cur_d = 0u16;
    while active > 0 {
        let b = (cur_d as usize) & 63;
        while let Some(idx) = buckets[b].pop() {
            active -= 1;
            if dist[idx] != cur_d {
                continue;
            }
            let x = idx % w;
            let y = idx / w;
            let step_from = {
                let raw = move_cost(move_type, terrain_with_ov(st, overrides, idx));
                let base = if raw >= 100 {
                    if ignore_impassable { 6 } else { 0xff }
                } else {
                    raw
                };
                if base == 0xff {
                    0xff
                } else {
                    base.saturating_add(extra_cost.map_or(0, |ec| ec[idx]))
                }
            };
            // Reverse edges: cost to move from neighbour `ni` INTO `idx` is cost of `idx`!
            if step_from == 0xff && cur_d > 0 {
                continue;
            }
            let edge_cost = if cur_d == 0 && step_from == 0xff {
                1u16
            } else {
                (step_from as u16).min(60)
            };
            let nd = cur_d.saturating_add(edge_cost);
            for dir in 0..4usize {
                let ni = match dir {
                    0 => { if y == 0 { continue; } idx - w }
                    1 => { if x + 1 >= w { continue; } idx + 1 }
                    2 => { if y + 1 >= h { continue; } idx + w }
                    _ => { if x == 0 { continue; } idx - 1 }
                };
                if !ignore_impassable && move_cost(move_type, terrain_with_ov(st, overrides, ni)) >= 100 {
                    continue;
                }
                if nd < dist[ni] {
                    dist[ni] = nd;
                    buckets[(nd as usize) & 63].push(ni);
                    active += 1;
                }
            }
        }
        cur_d = cur_d.wrapping_add(1);
        if cur_d > 2400 {
            break;
        }
    }
    dist
}

/// Builds a threat-weighted extra-cost grid for flanking ESCAPE Dijkstra:
/// - `zero_items == true` (0..=14): deep flanking around enemy clusters, ZOC walls, reinforcements, and ambushes.
/// - `zero_items == false` (0..=5): main's lighter detour budget so item-backed squads break out without timing out.
pub fn build_escape_threat_cost(
    inp: &PlannerInput,
    sim: &SimState,
    ambush_cells: &[bool],
    tm: &ThreatMap,
    enemy_slots: &[u8],
    goals: &[(usize, usize)],
    zero_items: bool,
) -> Vec<u8> {
    let st = &inp.st;
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let mut extra = vec![0u8; n];
    let cap: u8 = if zero_items { 14 } else { 5 };
    let amb_c: u8 = if zero_items { 10 } else { 6 };
    let occ_c: u8 = if zero_items { 12 } else { 5 };
    let zoc_c: u8 = if zero_items { 3 } else { 2 };
    let rein_c: u8 = if zero_items { 5 } else { 2 };
    for i in 0..n {
        let mut c = 0u8;
        let cnt = tm.cell_enemy_count[i];
        if zero_items {
            if cnt >= 3 {
                c = c.saturating_add(6);
            } else if cnt == 2 {
                c = c.saturating_add(4);
            } else if cnt == 1 {
                c = c.saturating_add(2);
            }
        } else if cnt > 0 {
            c = c.saturating_add(cnt.min(3));
        }
        c = c.min(cap);
        if ambush_cells[i] {
            c = c.saturating_add(amb_c).min(20);
        }
        extra[i] = c;
    }
    for &es in enemy_slots {
        let eu = &sim.units[es as usize];
        if eu.status != status::FIELD {
            continue;
        }
        let eidx = eu.y as usize * w + eu.x as usize;
        extra[eidx] = occ_c;
        if (eu.flags & unit_flag::CONFUSED) == 0 {
            for dir in 0..4usize {
                if let Some((nx, ny)) = neighbour(st, eu.x as usize, eu.y as usize, dir) {
                    let ni = ny * w + nx;
                    extra[ni] = extra[ni].saturating_add(zoc_c).min(cap);
                }
            }
        }
    }
    if !inp.turn_reinforcements.is_empty() {
        let cur_t1 = (inp.turn as i32) + 1;
        for rein in &inp.turn_reinforcements {
            let dt = (rein.turn as i32) - cur_t1;
            if dt >= 0 && dt <= 6 {
                let rc = if dt <= 2 { rein_c } else { (rein_c / 2).max(2) };
                for &(rx, ry) in &rein.spawn_coords {
                    let rxi = rx as usize;
                    let ryi = ry as usize;
                    let y0 = ryi.saturating_sub(2);
                    let y1 = (ryi + 2).min(h - 1);
                    let x0 = rxi.saturating_sub(2);
                    let x1 = (rxi + 2).min(w - 1);
                    for y in y0..=y1 {
                        for x in x0..=x1 {
                            if manhattan(x, y, rxi, ryi) <= 2 {
                                let idx = y * w + x;
                                extra[idx] = extra[idx].saturating_add(rc).min(cap);
                            }
                        }
                    }
                }
            }
        }
    }
    for &(gx, gy) in goals {
        if gx < w && gy < h {
            extra[gy * w + gx] = 0;
        }
    }
    extra
}

/// Builds a strict ambush-avoiding extra-cost grid (`amb_c = 45`) so switch/checkpoint runners
/// sweep cleanly around ambush trigger boxes (e.g. Gong'an 4 villages) without tripping reinforcements!
pub fn build_ambush_avoid_cost(
    st: &StaticData,
    ambush_cells: &[bool],
    tm: &ThreatMap,
    goals: &[(usize, usize)],
) -> Vec<u8> {
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let mut extra = vec![0u8; n];
    for i in 0..n {
        let mut c = 0u8;
        if ambush_cells[i] {
            c = c.saturating_add(45);
        }
        let cnt = tm.cell_enemy_count[i];
        if cnt > 0 {
            c = c.saturating_add((cnt.min(4)) * 3);
        }
        extra[i] = c.min(55);
    }
    for &(gx, gy) in goals {
        if gx < w && gy < h {
            extra[gy * w + gx] = 0;
        }
    }
    extra
}

/// Builds an ambush-only extra-cost grid (`amb_c = 16` only on ambush trigger boxes with threat >= 4)
/// so `EscapeDirect` sprints straight to the exit without stepping into a 6..12-unit ambush box 1 tile off-road!
pub fn build_ambush_only_cost(
    st: &StaticData,
    ambush_threat: &[u16],
    goals: &[(usize, usize)],
) -> Vec<u8> {
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let mut extra = vec![0u8; n];
    for i in 0..n {
        if ambush_threat[i] >= 4 {
            extra[i] = 16;
        }
    }
    for &(gx, gy) in goals {
        if gx < w && gy < h {
            extra[gy * w + gx] = 0;
        }
    }
    extra
}

/// Builds an orthogonal geometric half-plane flank cost (`side = -1` Left vs `+1` Right of the VIP->exit ray)
/// so escape playouts automatically explore BOTH flanking corridors (e.g. North highway vs South detour)
/// with 100% map-agnostic geometry!
pub fn build_escape_side_cost(
    st: &StaticData,
    vip_pos: (usize, usize),
    ambush_threat: &[u16],
    tm: &ThreatMap,
    goals: &[(usize, usize)],
    side: i8,
    use_threat: bool,
) -> Vec<u8> {
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let mut extra = vec![0u8; n];
    let (vx, vy) = (vip_pos.0 as i32, vip_pos.1 as i32);
    let (gx, gy) = goals.first().copied().unwrap_or((0, 0));
    let dx = (gx as i32) - vx;
    let dy = (gy as i32) - vy;
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let idx = row + x;
            let mut c = if ambush_threat[idx] >= 4 { 16u8 } else { 0u8 };
            if use_threat {
                let ec = tm.cell_enemy_count[idx].min(4);
                if ec > 0 {
                    c = c.saturating_add(ec.saturating_mul(4));
                }
            }
            let cross = dx * ((y as i32) - vy) - dy * ((x as i32) - vx);
            if (side < 0 && cross > 0) || (side > 0 && cross < 0) {
                c = c.saturating_add(if use_threat { 7 } else { 6 });
            }
            extra[idx] = c;
        }
    }
    for &(ex, ey) in goals {
        if ex < w && ey < h {
            extra[ey * w + ex] = 0;
        }
    }
    extra
}

/// Fast per-enemy threat precomputation for candidate scoring.
#[derive(Clone, Debug)]
pub struct ThreatMap {
    pub cell_enemy_count: Vec<u8>,
    pub cell_max_single_atk: Vec<u16>,
    pub cell_sum_atk: Vec<u16>,
    pub cell_has_control: Vec<u8>,
    pub enemy_slots: Vec<u8>,
    pub enemy_can_hit: Vec<Vec<u8>>, // per-enemy bit/flag (1=can hit cell)
}

/// Returns a bitmask of enemy slots (0..64) scheduled to wake from HOLD via same-turn `SET_AI` (`rein.turn == inp.turn + 1`).
#[inline]
pub fn waking_now_mask(inp: &PlannerInput) -> u64 {
    if inp.turn_reinforcements.is_empty() {
        return 0;
    }
    let cur_t1 = (inp.turn as usize) + 1;
    let mut mask = 0u64;
    for rein in &inp.turn_reinforcements {
        if (rein.turn as usize) == cur_t1 {
            for w in &rein.wakeups {
                if w.mode != ai_mode::HOLD && (w.slot as usize) < 64 {
                    mask |= 1u64 << (w.slot as u32);
                }
            }
        }
    }
    mask
}

pub fn compute_threat_map(st: &StaticData, sim: &SimState, enemy_slots: &[u8]) -> ThreatMap {
    compute_threat_map_with_wakeups(st, sim, enemy_slots, 0)
}

pub fn compute_threat_map_with_wakeups(
    st: &StaticData,
    sim: &SimState,
    enemy_slots: &[u8],
    waking_mask: u64,
) -> ThreatMap {
    let n = st.width * st.height;
    let mut cell_enemy_count = vec![0u8; n];
    let mut cell_max_single_atk = vec![0u16; n];
    let mut cell_sum_atk = vec![0u16; n];
    let mut cell_has_control = vec![0u8; n];
    let mut enemy_can_hit: Vec<Vec<u8>> = Vec::with_capacity(enemy_slots.len());
    let mut grid = vec![NONE; n];
    let mut offs = [(0i8, 0i8); 28];

    for &es in enemy_slots {
        let eu = sim.units[es as usize];
        let mut hit = vec![0u8; n];
        if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
            enemy_can_hit.push(hit);
            continue;
        }
        let eo = sim.officer_of(es);
        let wakes_now = (es as usize) < 64 && ((waking_mask >> (es as u32)) & 1) != 0;
        let mp = if eu.mode == ai_mode::HOLD && !wakes_now {
            0
        } else {
            move_points(eo, &st.items)
        };
        if mp > 0 {
            flood_move(
                st,
                sim,
                es,
                (eu.x as usize, eu.y as usize),
                &mut grid,
                0,
                mp,
                None,
                None,
                None,
                |_, _| {},
            );
        } else {
            grid.fill(NONE);
            grid[eu.y as usize * st.width + eu.x as usize] = 0;
        }

        let rt = CLASS_RANGE[eo.cls as usize];
        let mut castable = [0u8; TACTIC_COUNT];
        let cn = castable_tactics_into(eo, eu.mp, &st.learn, &mut castable);
        let mut max_off_range = NONE;
        let mut has_ctrl = false;
        for ci in 0..cn {
            let t = castable[ci];
            if t <= 14 {
                let p = TACTIC_POWER[t as usize] | 0x80;
                if max_off_range == NONE || (p & 0x7f) > (max_off_range & 0x7f) {
                    max_off_range = p;
                }
            } else if t <= 17 {
                has_ctrl = true;
            }
        }
        let approx_atk = attack_power(eo, eu.morale, &st.items).clamp(1, 3000) as u16;
        let w = st.width as i32;
        let h = st.height as i32;

        // Mark cells reachable for attack from every reachable stop tile
        let n_phys = if rt != NONE {
            range_offsets_into(rt, false, &mut offs)
        } else {
            0
        };
        let mut tac_offs = [(0i8, 0i8); 28];
        let n_tac = if max_off_range != NONE {
            range_offsets_into(max_off_range, false, &mut tac_offs)
        } else {
            0
        };

        let max_r = (mp as usize) + 3;
        let ry0 = (eu.y as usize).saturating_sub(mp as usize);
        let ry1 = ((eu.y as usize) + (mp as usize)).min(st.height - 1);
        let rx0 = (eu.x as usize).saturating_sub(mp as usize);
        let rx1 = ((eu.x as usize) + (mp as usize)).min(st.width - 1);

        // Mark cells reachable for attack from every reachable stop tile (exact bounding box!)
        for ry in ry0..=ry1 {
            let row = ry * st.width;
            for rx in rx0..=rx1 {
                let idx = row + rx;
                if grid[idx] == NONE {
                    continue;
                }
                let occ = sim.unit_at[idx];
                if occ != NONE && occ != es {
                    // Player allies and immobile (HOLD/CONFUSED) enemies block stopping here;
                    // mobile enemies can vacate their tile during Enemy Phase, allowing a 2nd enemy to strike!
                    if side_of(occ)
                        || sim.units[occ as usize].mode == ai_mode::HOLD
                        || (sim.units[occ as usize].flags & unit_flag::CONFUSED) != 0
                    {
                        continue;
                    }
                }
                let rxi = rx as i32;
                let ryi = ry as i32;
                for i in 0..n_phys {
                    let cx = rxi + offs[i].0 as i32;
                    let cy = ryi + offs[i].1 as i32;
                    if cx >= 0 && cy >= 0 && cx < w && cy < h {
                        hit[cy as usize * st.width + cx as usize] |= 1;
                    }
                }
                for i in 0..n_tac {
                    let cx = rxi + tac_offs[i].0 as i32;
                    let cy = ryi + tac_offs[i].1 as i32;
                    if cx >= 0 && cy >= 0 && cx < w && cy < h {
                        hit[cy as usize * st.width + cx as usize] |= 2;
                    }
                }
            }
        }

        let by0 = (eu.y as usize).saturating_sub(max_r);
        let by1 = ((eu.y as usize) + max_r).min(st.height - 1);
        let bx0 = (eu.x as usize).saturating_sub(max_r);
        let bx1 = ((eu.x as usize) + max_r).min(st.width - 1);
        for y in by0..=by1 {
            let row = y * st.width;
            for x in bx0..=bx1 {
                let idx = row + x;
                if hit[idx] != 0 {
                    cell_enemy_count[idx] = cell_enemy_count[idx].saturating_add(1);
                    cell_sum_atk[idx] = cell_sum_atk[idx].saturating_add(approx_atk);
                    if approx_atk > cell_max_single_atk[idx] {
                        cell_max_single_atk[idx] = approx_atk;
                    }
                    if has_ctrl {
                        cell_has_control[idx] = 1;
                    }
                }
            }
        }
        enemy_can_hit.push(hit);
    }

    ThreatMap {
        cell_enemy_count,
        cell_max_single_atk,
        cell_sum_atk,
        cell_has_control,
        enemy_slots: enemy_slots.to_vec(),
        enemy_can_hit,
    }
}

/// Estimates incoming damage to `slot` standing at `(tx, ty)` from active enemies.
pub fn estimate_cell_damage(
    st: &StaticData,
    sim: &SimState,
    tm: &ThreatMap,
    slot: u8,
    tx: usize,
    ty: usize,
    ignore_enemy: u8,
) -> (i32, i32, u8) {
    let idx = ty * st.width + tx;
    if tm.cell_enemy_count[idx] == 0 {
        return (0, 0, 0);
    }
    let u = &sim.units[slot as usize];
    let o = sim.officer_of(slot);
    let def = defence_power(o, u.morale, &st.items);
    let terr = sim.terrain_idx(st, idx);
    let mut total = 0i32;
    let mut max_hit = 0i32;
    let mut attackers = 0u8;
    for (ei, &es) in tm.enemy_slots.iter().enumerate() {
        if es == ignore_enemy {
            continue;
        }
        let flags = tm.enemy_can_hit[ei][idx];
        if flags == 0 {
            continue;
        }
        let eu = &sim.units[es as usize];
        if eu.status != status::FIELD || (eu.flags & unit_flag::CONFUSED) != 0 {
            continue;
        }
        let eo = sim.officer_of(es);
        let mut dmg = 0i32;
        if (flags & 1) != 0 {
            let pd = physical_damage(
                attack_power(eo, eu.morale, &st.items),
                def,
                eo.cls,
                o.cls,
                terr,
                o.hp,
                false,
            ) as i32;
            dmg = dmg.max(pd);
        }
        if (flags & 2) != 0 {
            // Expected offensive tactic damage approximation
            let base = 420 + (eo.intel as i32) * 2 - (o.intel as i32);
            let td = if resists_tactics(o.cls) { base / 2 } else { base }.max(80);
            dmg = dmg.max(td.min(o.hp as i32));
        }
        total += dmg;
        if dmg > max_hit {
            max_hit = dmg;
        }
        attackers = attackers.saturating_add(1);
    }
    (total, max_hit, attackers)
}

#[derive(Clone, Debug)]
pub struct BattleCtx {
    pub rem_turns: i32,
    pub finish_buffer: i32,
    pub pace_ratio: f32,
    pub pace_tight: bool,
    pub vip_mask: u16,
    pub leader_slot: u8,
    pub boss_slot: u8,
    pub sandbag_slot: u8,
    pub boss_actively_charging: bool,
    pub boss_on_rec: bool,
    pub hold_boss_cleanup: bool,
    pub npc_threatens_boss: bool,
    pub nearby_enemies: usize,
    pub nearby_charging_enemies: usize,
    pub total_team_hp_items: usize,
    pub has_band_unit: bool,
    pub has_area_heal: bool,
    pub has_heal_tactic: bool,
    pub avg_squad_hp_ratio: f32,
    pub hp_shadow_price: f32,
    pub safe_farm_allowed: bool,
    pub escape_reachable: bool,
    pub escape_turns_needed: i32,
    pub all_rec_coords: Vec<(usize, usize)>,
    pub frontage: Vec<u8>,
    pub choke_coords: Vec<(usize, usize)>,
    pub split_army: bool,
    pub escape_cells: Vec<bool>,
    pub ambush_cells: Vec<bool>,
    pub ambush_threat: Vec<u16>,
    pub rein_threat: Vec<u8>,
    pub victory_switch_mask: u32,
    pub all_switch_mask: u32,
    pub has_victory_switches: bool,
    pub has_area_ambushes: bool,
    pub all_enemies_in_ambush: bool,
    pub non_ambush_reachable: Vec<bool>,
    pub vip_hp_ratio: f32,
    pub progress_map: Option<Vec<u16>>,
    pub escape_map: Option<Vec<u16>>,
    pub dir_duel_map: Option<Vec<u16>>,
    pub dir_duel_target_xy: Option<(u8, u8)>,
    pub tracked_ours: Vec<u8>,
    pub actable_ours_count: usize,
    pub init_enemy_count: usize,
    pub init_enemy_hp: i32,
    pub init_boss_hp: i32,
    pub init_progress_sum: i32,
    pub init_unit_dist: [u16; PLAYER_SLOTS],
    pub init_escape_dist: i32,
    pub init_unit_exp: [i32; PLAYER_SLOTS],
}

/// Computes scheduled turn-reinforcement proximity threat (0..=6) at `(tx, ty)` for 1-based turn `cur_t1`.
/// Returns non-zero when an unspawned reinforcement wave arrives in 1..=3 turns near `(tx, ty)`.
#[inline]
pub fn rein_threat_at(inp: &PlannerInput, cur_t1: i32, tx: usize, ty: usize) -> u8 {
    if inp.turn_reinforcements.is_empty() {
        return 0;
    }
    let mut sum = 0u8;
    for rein in &inp.turn_reinforcements {
        let dt = (rein.turn as i32) - cur_t1;
        if !(1..=3).contains(&dt) || rein.spawn_coords.is_empty() {
            continue;
        }
        let rad = (6 - dt) as usize; // dt=1 -> 5, dt=2 -> 4, dt=3 -> 3
        let mut best_w = 0u8;
        for &(rx, ry) in &rein.spawn_coords {
            let d = manhattan(tx, ty, rx as usize, ry as usize);
            if d <= rad {
                let w = match dt {
                    1 => if d <= 2 { 4 } else if d == 3 { 3 } else if d == 4 { 2 } else { 1 },
                    2 => if d <= 2 { 2 } else { 1 },
                    _ => 1,
                };
                if w > best_w {
                    best_w = w;
                    if best_w >= 4 {
                        break;
                    }
                }
            }
        }
        sum = sum.saturating_add(best_w).min(6);
    }
    sum
}

impl BattleCtx {
    #[inline]
    pub fn is_vip(&self, slot: u8) -> bool {
        (slot as usize) < PLAYER_SLOTS && ((self.vip_mask >> slot) & 1) != 0
    }

    #[inline]
    pub fn can_trigger_exit(&self, inp: &PlannerInput, slot: u8) -> bool {
        if (slot as usize) >= PLAYER_SLOTS {
            return false;
        }
        if inp.exit_actor_mask != 0 {
            return ((inp.exit_actor_mask >> slot) & 1) != 0;
        }
        inp.any_ally_exit || slot == self.leader_slot || self.is_vip(slot)
    }

    #[inline]
    pub fn exit_runner_slot(&self, inp: &PlannerInput, sim: &SimState) -> u8 {
        if !inp.any_ally_exit && !inp.escape_coords.is_empty() {
            for &os in &self.tracked_ours {
                if sim.units[os as usize].status == status::FIELD && self.can_trigger_exit(inp, os) {
                    return os;
                }
            }
        }
        self.leader_slot
    }

    #[inline]
    pub fn special_objective_target(
        &self,
        inp: &PlannerInput,
        sim: &SimState,
        triggered_switch_mask: u32,
    ) -> Option<(u8, usize, usize, u8)> {
        let st = &inp.st;
        // Pass 0: Active instant-win or boss-defect duel (non-VIP preferred when eligible)
        let mut best_nonvip: Option<(i32, u8, usize, usize, u8)> = None;
        let mut best_vip: Option<(i32, u8, usize, usize, u8)> = None;
        for d in &inp.duels {
            let wins_now = d.ends_battle || (d.is_defect && d.enemy_slot == self.boss_slot);
            if !wins_now
                || sim.units[d.ally_slot as usize].status != status::FIELD
                || sim.units[d.enemy_slot as usize].status != status::FIELD
            {
                continue;
            }
            let s = d.ally_slot;
            let u = &sim.units[s as usize];
            let o = sim.officer_of(s);
            let eu = &sim.units[d.enemy_slot as usize];
            let mp = (move_points(o, &st.items) as i32).max(2);
            let dist = manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) as i32;
            let supp_pen = if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY { 80 } else { 0 };
            let hp_bonus = (o.hp as i32) / 120;
            let rank = (dist * 12) / mp + supp_pen - hp_bonus;
            let entry = (rank, s, eu.x as usize, eu.y as usize, d.enemy_slot);
            if self.is_vip(s) {
                if best_vip.map_or(true, |b| rank < b.0) {
                    best_vip = Some(entry);
                }
            } else if best_nonvip.map_or(true, |b| rank < b.0) {
                best_nonvip = Some(entry);
            }
        }
        if let Some((_, s, gx, gy, es)) = best_nonvip.or(best_vip) {
            return Some((s, gx, gy, es));
        }
        // Pass 1: Untriggered victory or map-gate switches (victory switches prioritized first)
        if self.all_switch_mask != 0 && (triggered_switch_mask & self.all_switch_mask) != self.all_switch_mask {
            let mut best_sw: Option<(u8, i32, u8, usize, usize)> = None;
            for (ti, tr) in inp.treasures.iter().enumerate() {
                if !tr.is_switch || (ti < 32 && ((triggered_switch_mask >> ti) & 1) != 0) {
                    continue;
                }
                let prio = if tr.is_victory_switch { 0u8 } else { 1u8 };
                for &s in &self.tracked_ours {
                    let u = &sim.units[s as usize];
                    if u.status != status::FIELD {
                        continue;
                    }
                    let oid = u.officer as usize;
                    let my_id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
                    if tr.who_officer != NONE_U16 && tr.who_officer != my_id {
                        continue;
                    }
                    if tr.who_officer == NONE_U16 && self.is_vip(s) {
                        continue;
                    }
                    let o = sim.officer_of(s);
                    let mp = (move_points(o, &st.items) as i32).max(2);
                    let dist = manhattan(u.x as usize, u.y as usize, tr.x as usize, tr.y as usize) as i32;
                    let supp_pen = if o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY { 50 } else { 0 };
                    let rank = (dist * 12) / mp + supp_pen;
                    if best_sw.map_or(true, |(bp, br, _, _, _)| (prio, rank) < (bp, br)) {
                        best_sw = Some((prio, rank, s, tr.x as usize, tr.y as usize));
                    }
                }
            }
            if let Some((_, _, s, gx, gy)) = best_sw {
                return Some((s, gx, gy, NONE));
            }
        }
        // Pass 2: Active map-unlock duels
        let mut best_unl: Option<(i32, u8, usize, usize, u8)> = None;
        for d in &inp.duels {
            if !d.is_map_unlock
                || sim.units[d.ally_slot as usize].status != status::FIELD
                || sim.units[d.enemy_slot as usize].status != status::FIELD
            {
                continue;
            }
            let s = d.ally_slot;
            let u = &sim.units[s as usize];
            let o = sim.officer_of(s);
            let eu = &sim.units[d.enemy_slot as usize];
            let mp = (move_points(o, &st.items) as i32).max(2);
            let dist = manhattan(u.x as usize, u.y as usize, eu.x as usize, eu.y as usize) as i32;
            let rank = (dist * 12) / mp;
            if best_unl.map_or(true, |b| rank < b.0) {
                best_unl = Some((rank, s, eu.x as usize, eu.y as usize, d.enemy_slot));
            }
        }
        best_unl.map(|(_, s, gx, gy, es)| (s, gx, gy, es))
    }

    #[inline]
    pub fn special_runner_slot(&self, inp: &PlannerInput, sim: &SimState, triggered_switch_mask: u32) -> u8 {
        self.special_objective_target(inp, sim, triggered_switch_mask)
            .map_or(self.leader_slot, |x| x.0)
    }
}

pub fn build_battle_ctx(inp: &PlannerInput) -> BattleCtx {
    let st = &inp.st;
    let sim = &inp.sim;
    let w = st.width;
    let h = st.height;
    let n = w * h;
    let actable_ours_count = get_actable_ours(st, sim).len();
    let our_slots = get_alive_ours(st, sim);
    let enemy_slots = get_alive_enemies(sim);

    // VIP mask
    let mut vip_mask = 0u16;
    for s in 0..PLAYER_SLOTS {
        if sim.units[s].status != status::FIELD {
            continue;
        }
        let oid = sim.units[s].officer as usize;
        let id = if oid < st.officer_ids.len() { st.officer_ids[oid] } else { oid as u16 };
        if s as u8 == inp.leader_slot || id == 0 || inp.vip_officer_ids.contains(&id) {
            vip_mask |= 1u16 << s;
        }
    }

    // Recovery terrain coords
    let mut all_rec_coords = Vec::new();
    for y in 0..h {
        for x in 0..w {
            if on_recovery_terrain(st, x, y) {
                all_rec_coords.push((x, y));
            }
        }
    }

    // Escape & ambush cell bitsets
    let mut escape_cells = vec![false; n];
    let mut esc_goals = Vec::new();
    for &(ex, ey) in &inp.escape_coords {
        if (ex as usize) < w && (ey as usize) < h {
            escape_cells[ey as usize * w + ex as usize] = true;
            esc_goals.push((ex as usize, ey as usize));
        }
    }
    let mut ambush_cells = vec![false; n];
    let mut ambush_threat = vec![0u16; n];
    let mut has_area_ambushes = false;
    for az in &inp.ambushes {
        if az.x1 == 255 {
            continue; // Defeat-triggered wakeup/reinforcement (not a map rectangle!)
        }
        has_area_ambushes = true;
        let thr = (az.spawn_count as u16).saturating_add(az.wakeups.len() as u16).max(1);
        for y in (az.y1 as usize)..=(az.y2 as usize).min(h.saturating_sub(1)) {
            for x in (az.x1 as usize)..=(az.x2 as usize).min(w.saturating_sub(1)) {
                let idx = y * w + x;
                ambush_cells[idx] = true;
                ambush_threat[idx] = ambush_threat[idx].saturating_add(thr);
            }
        }
    }
    let mut rein_threat = vec![0u8; n];
    if !inp.turn_reinforcements.is_empty() {
        let cur_t1 = (inp.turn as i32) + 1;
        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                let rt = rein_threat_at(inp, cur_t1, x, y);
                if rt > 0 {
                    rein_threat[row + x] = rt;
                }
            }
        }
    }
    let mut victory_switch_mask = 0u32;
    let mut all_switch_mask = 0u32;
    for (ti, tr) in inp.treasures.iter().enumerate() {
        if ti < 32 && tr.is_switch {
            all_switch_mask |= 1u32 << ti;
            if tr.is_victory_switch {
                victory_switch_mask |= 1u32 << ti;
            }
        }
    }
    let has_victory_switches = victory_switch_mask != 0;
    let mut non_ambush_reachable = vec![true; w * h];
    if has_area_ambushes && !our_slots.is_empty() {
        non_ambush_reachable.fill(false);
        let mut q: Vec<(usize, usize)> = Vec::with_capacity(w * h);
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let ox = ou.x as usize;
            let oy = ou.y as usize;
            let oidx = oy * w + ox;
            if !ambush_cells[oidx] && !non_ambush_reachable[oidx] {
                non_ambush_reachable[oidx] = true;
                q.push((ox, oy));
            }
        }
        let mut head = 0usize;
        while head < q.len() {
            let (cx, cy) = q[head];
            head += 1;
            for dir in 0..4usize {
                if let Some((nx, ny)) = neighbour(st, cx, cy, dir) {
                    let nidx = ny * w + nx;
                    if non_ambush_reachable[nidx] || ambush_cells[nidx] {
                        continue;
                    }
                    if move_cost(0, sim.terrain_idx(st, nidx)) < 100 {
                        non_ambush_reachable[nidx] = true;
                        q.push((nx, ny));
                    }
                }
            }
        }
    }
    let all_enemies_in_ambush = !enemy_slots.is_empty()
        && has_area_ambushes
        && enemy_slots.iter().all(|&es| {
            let eu = &sim.units[es as usize];
            let idx = eu.y as usize * w + eu.x as usize;
            ambush_cells[idx] || !non_ambush_reachable[idx]
        });
    let vip_hp_ratio = if inp.leader_slot != NONE && sim.units[inp.leader_slot as usize].status == status::FIELD {
        let lo = sim.officer_of(inp.leader_slot);
        (lo.hp as f32) / (max_hp(lo).max(1) as f32)
    } else {
        1.0
    };

    // Team resources & health
    let mut total_team_hp_items = 0usize;
    let mut has_band_unit = false;
    let mut has_area_heal = false;
    let mut has_heal_tactic = false;
    let mut hp_ratio_sum = 0.0f32;
    let mut alive_ours_cnt = 0usize;

    for &s in &our_slots {
        let u = &sim.units[s as usize];
        let o = sim.officer_of(s);
        let mh = max_hp(o).max(1) as f32;
        hp_ratio_sum += (o.hp as f32) / mh;
        alive_ours_cnt += 1;
        if o.cls == CLASS_BAND {
            has_band_unit = true;
        }
        for &id in &o.items {
            if let Some(sp) = healing_item_spec(id) {
                if (sp.kind & 1) != 0 {
                    total_team_hp_items += 1;
                }
            }
        }
        let mut castable = [0u8; TACTIC_COUNT];
        let cn = castable_tactics_into(o, u.mp, &st.learn, &mut castable);
        for ci in 0..cn {
            let t = castable[ci];
            if t >= 30 {
                has_area_heal = true;
                has_heal_tactic = true;
            } else if t >= 24 {
                has_heal_tactic = true;
            }
        }
    }
    let avg_squad_hp_ratio = if alive_ours_cnt > 0 {
        hp_ratio_sum / (alive_ours_cnt as f32)
    } else {
        1.0
    };

    // Nearby enemies & boss charging check (uses move_points + 2 for Red Hare cavalry bosses!)
    let mut nearby_enemies = 0usize;
    let mut nearby_charging_enemies = 0usize;
    for &es in &enemy_slots {
        let eu = &sim.units[es as usize];
        let mut min_d = 999usize;
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let d = manhattan(eu.x as usize, eu.y as usize, ou.x as usize, ou.y as usize);
            if d < min_d {
                min_d = d;
            }
        }
        if min_d <= 8 {
            nearby_enemies += 1;
            if eu.mode != ai_mode::HOLD && eu.mode != ai_mode::WAIT && (eu.flags & unit_flag::CONFUSED) == 0 {
                nearby_charging_enemies += 1;
            }
        }
    }

    let boss_slot = if inp.boss_slot != NONE && sim.units[inp.boss_slot as usize].status == status::FIELD {
        inp.boss_slot
    } else if sim.units[PLAYER_SLOTS].status == status::FIELD {
        PLAYER_SLOTS as u8
    } else {
        NONE
    };

    let mut boss_actively_charging = false;
    let mut npc_threatens_boss = false;
    let mut init_boss_hp = 0i32;
    if boss_slot != NONE {
        let bu = &sim.units[boss_slot as usize];
        let bo = sim.officer_of(boss_slot);
        init_boss_hp = bo.hp as i32;
        let mut min_d = 999usize;
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let d = manhattan(bu.x as usize, bu.y as usize, ou.x as usize, ou.y as usize);
            if d < min_d {
                min_d = d;
            }
        }
        let charge_reach = (move_points(bo, &st.items) as usize + 2).max(8);
        let weak_on_rec = on_recovery_terrain(st, bu.x as usize, bu.y as usize)
            && bo.hp <= ((max_hp(bo) as u32 * 60) / 100) as u16;
        boss_actively_charging =
            bu.mode != ai_mode::HOLD && bu.mode != ai_mode::WAIT && min_d <= charge_reach && !weak_on_rec;

        for ps in 0..PLAYER_SLOTS {
            if st.is_controllable(ps as u8) || sim.units[ps].status != status::FIELD {
                continue;
            }
            let pu = &sim.units[ps];
            if bo.hp <= 420 && manhattan(pu.x as usize, pu.y as usize, bu.x as usize, bu.y as usize) <= 7 {
                npc_threatens_boss = true;
                break;
            }
        }
    }

    // Check if any ally already has a 0-damage infinite-EXP tactic (#15..#20 Confuse/MoraleDrop, #30..#35 Area)
    let has_zero_dmg_tac = our_slots.iter().any(|&os| {
        let o = sim.officer_of(os);
        let u = &sim.units[os as usize];
        let mut cbuf = [0u8; TACTIC_COUNT];
        let clen = castable_tactics_into(o, u.mp, &st.learn, &mut cbuf);
        cbuf[..clen].iter().any(|&t| (15..=20).contains(&t) || t >= 30)
    });

    // Sandbag selection:
    // - Once squad has #15/#18/#30/#33 (0-dmg infinite Lv.99 engine): Band/Supply > Boxable Archer > on_rec/HOLD!
    // - Early game BEFORE #15/#18: NEVER pick a deadly melee boss over a safe Archer/Support/recovery-tile/low-damage non-boss
    //   (boss_slot is already separately spared by is_protected_boss!).
    let vip_ref_slot = if inp.leader_slot != NONE && sim.units[inp.leader_slot as usize].status == status::FIELD {
        inp.leader_slot
    } else {
        *our_slots.first().unwrap_or(&0)
    };
    let vip_ref_o = sim.officer_of(vip_ref_slot);
    let vip_ref_u = &sim.units[vip_ref_slot as usize];
    let vip_ref_mhp = max_hp(vip_ref_o).max(1) as f32;
    let est_vip_hit = |es: u8| -> f32 {
        let eu = &sim.units[es as usize];
        let eo = sim.officer_of(es);
        if eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17 || (3..=5).contains(&eo.cls) {
            return 0.0;
        }
        physical_damage(
            attack_power(eo, eu.morale.max(75), &st.items),
            defence_power(vip_ref_o, vip_ref_u.morale.max(75), &st.items),
            eo.cls,
            vip_ref_o.cls,
            0,
            vip_ref_o.hp.max(max_hp(vip_ref_o)),
            false,
        ) as f32
    };
    let any_safe_nonboss = enemy_slots.iter().any(|&es| {
        if es == boss_slot {
            return false;
        }
        let eu = &sim.units[es as usize];
        let eo = sim.officer_of(es);
        let on_rec = on_recovery_terrain(st, eu.x as usize, eu.y as usize);
        eo.cls == CLASS_BAND
            || eo.cls == CLASS_SUPPLY
            || eo.cls == 17
            || (3..=5).contains(&eo.cls)
            || (on_rec && est_vip_hit(es) < vip_ref_mhp * 0.42)
            || est_vip_hit(es) < vip_ref_mhp * 0.34
    });

    let mut sandbag_slot = NONE;
    let mut best_sb_sc = -1_000_000i32;
    for &es in &enemy_slots {
        let eu = &sim.units[es as usize];
        let eo = sim.officer_of(es);
        let on_rec = on_recovery_terrain(st, eu.x as usize, eu.y as usize);
        let is_harmless_sup = eo.cls == CLASS_BAND || eo.cls == CLASS_SUPPLY || eo.cls == 17;
        let is_boxable_archer = (3..=5).contains(&eo.cls);
        let is_passive = eu.mode == ai_mode::HOLD || eu.mode == ai_mode::WAIT;
        let e_vip_dmg = est_vip_hit(es);
        let deadly_to_vip = !is_harmless_sup && !is_boxable_archer && e_vip_dmg >= vip_ref_mhp * 0.36;
        let mut min_d = 999usize;
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let d = manhattan(eu.x as usize, eu.y as usize, ou.x as usize, ou.y as usize);
            if d < min_d {
                min_d = d;
            }
        }
        let is_ending_duel_boss = es == boss_slot
            && !inp.rout_victory_only
            && inp.duels.iter().any(|d| {
                d.ends_battle
                    && d.enemy_slot == es
                    && sim.units[d.ally_slot as usize].status == status::FIELD
            });
        let mut s_val = (eo.level as i32) * 35;
        if is_harmless_sup {
            s_val += 2_400;
        } else if is_boxable_archer {
            s_val += if has_zero_dmg_tac { 1_800 } else { 2_200 };
        }
        if on_rec {
            s_val += if is_harmless_sup || is_boxable_archer {
                3_400
            } else if has_zero_dmg_tac {
                1_600
            } else if !deadly_to_vip {
                3_200
            } else {
                1_800
            };
        }
        if eu.mode == ai_mode::HOLD {
            s_val += 750;
        } else if eu.mode == ai_mode::WAIT {
            if is_harmless_sup || is_boxable_archer {
                s_val += 250;
            } else {
                s_val -= 450; // WAIT melee/cavalry wakes up and charges — NEVER protect it as a sandbag!
            }
        } else if !is_harmless_sup && !is_boxable_archer {
            s_val -= if !has_zero_dmg_tac && !deadly_to_vip && on_rec { 200 } else { 900 };
        }
        let is_defect_boss = es == boss_slot
            && !inp.rout_victory_only
            && inp.duels.iter().any(|d| {
                d.is_defect
                    && d.enemy_slot == es
                    && sim.units[d.ally_slot as usize].status == status::FIELD
            });
        let has_other_nonboss = enemy_slots.iter().any(|&oe| oe != es && (inp.rout_victory_only || oe != boss_slot));
        if is_defect_boss && has_other_nonboss {
            s_val -= 2_400; // Spare a non-boss sandbag instead of a defect-boss who cannot be damaged low or approached by VIP!
        } else if es == boss_slot && !inp.rout_victory_only && !has_zero_dmg_tac && deadly_to_vip && any_safe_nonboss {
            s_val -= 2_800; // Deadly early boss stays separately protected as battle-ender; farm a safe non-boss instead!
        } else if is_ending_duel_boss && (on_rec || eu.mode == ai_mode::HOLD) && (has_zero_dmg_tac || !any_safe_nonboss) {
            s_val += 1_400; // Immobile/fortress boss with instant-ending duel is a guaranteed 1-step finisher!
        } else if es == boss_slot && !inp.rout_victory_only && (on_rec || is_passive || is_harmless_sup || is_boxable_archer) && !deadly_to_vip {
            s_val += 200;
        }
        s_val -= (min_d as i32) * 10;
        if s_val > best_sb_sc {
            best_sb_sc = s_val;
            sandbag_slot = es;
        }
    }
    if inp.directive.active {
        let dsb = inp.directive.sandbag_slot;
        if dsb != NONE
            && (dsb as usize) >= PLAYER_SLOTS
            && (dsb as usize) < UNIT_SLOTS
            && sim.units[dsb as usize].status == status::FIELD
        {
            sandbag_slot = dsb;
        }
    }

    // Turn budget & pace
    let rem_turns = (inp.turn_limit as i32 - inp.turn as i32).max(0);
    let finish_buffer = if boss_slot != NONE && !inp.rout_victory_only {
        if on_recovery_terrain(
            st,
            sim.units[boss_slot as usize].x as usize,
            sim.units[boss_slot as usize].y as usize,
        ) {
            6
        } else {
            3
        }
    } else {
        (enemy_slots.len() as i32 / 2).clamp(2, 6)
    };

    let slot_can_exit = |os: u8| -> bool {
        if inp.exit_actor_mask != 0 {
            ((inp.exit_actor_mask >> os) & 1) != 0
        } else {
            inp.any_ally_exit || os == inp.leader_slot || ((vip_mask >> os) & 1) != 0
        }
    };

    // Escape distance map (raw for turn budget & monotonic rollout escape_progress across ALL exit-eligible units!)
    let mut escape_map = None;
    let mut escape_turns_needed = 999i32;
    let mut init_escape_dist = 0xffffi32;
    let primary_escaper = our_slots
        .iter()
        .copied()
        .find(|&os| slot_can_exit(os) && sim.units[os as usize].status == status::FIELD);
    if !esc_goals.is_empty() {
        if let Some(pes) = primary_escaper {
            let pmt = sim.move_type_of(&sim.units[pes as usize]);
            let emap = distance_map_to(st, &esc_goals, pmt, false, None);
            for &os in &our_slots {
                if !slot_can_exit(os) || sim.units[os as usize].status != status::FIELD {
                    continue;
                }
                let ou = &sim.units[os as usize];
                let d = emap[ou.y as usize * w + ou.x as usize] as i32;
                if d < init_escape_dist {
                    init_escape_dist = d;
                }
                if d < 0xffff {
                    let mv = (move_points(sim.officer_of(os), &st.items) as i32).max(2);
                    let t = (d + mv - 1) / mv;
                    if t < escape_turns_needed {
                        escape_turns_needed = t;
                    }
                }
            }
            escape_map = Some(emap);
        }
    }
    let exit_proven_inactive = our_slots.iter().any(|&os| {
        if !slot_can_exit(os) {
            return false;
        }
        let ou = &sim.units[os as usize];
        ou.status == status::FIELD && escape_cells[ou.y as usize * w + ou.x as usize]
    });
    if exit_proven_inactive {
        for c in &mut escape_cells {
            *c = false;
        }
    }
    let escape_reachable = !exit_proven_inactive && escape_turns_needed < 999 && escape_turns_needed <= rem_turns.max(1);

    // Progress distance map toward boss or enemies
    let mut progress_map = None;
    let mut avg_dist_to_goal = 0.0f32;
    if !our_slots.is_empty() && !enemy_slots.is_empty() {
        let goals: Vec<(usize, usize)> = if boss_slot != NONE
            && !inp.rout_victory_only
            && (rem_turns <= finish_buffer + 4 || boss_actively_charging)
        {
            let bu = &sim.units[boss_slot as usize];
            vec![(bu.x as usize, bu.y as usize)]
        } else {
            enemy_slots
                .iter()
                .map(|&es| (sim.units[es as usize].x as usize, sim.units[es as usize].y as usize))
                .collect()
        };
        let mt = sim.move_type_of(&sim.units[our_slots[0] as usize]);
        let mut pm = distance_map_to(st, &goals, mt, false, None);
        if pm[sim.units[our_slots[0] as usize].y as usize * w + sim.units[our_slots[0] as usize].x as usize] == 0xffff {
            pm = distance_map_to(st, &goals, mt, true, None);
        }
        let mut dsum = 0i32;
        let mut dcnt = 0i32;
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let d = pm[ou.y as usize * w + ou.x as usize];
            if d < 0xffff {
                dsum += d as i32;
                dcnt += 1;
            }
        }
        if dcnt > 0 {
            avg_dist_to_goal = (dsum as f32) / (dcnt as f32);
        }
        progress_map = Some(pm);
    }

    let est_turns_needed = (avg_dist_to_goal / 3.2) + (enemy_slots.len() as f32 * 0.55) + 2.0;
    let pace_ratio = if rem_turns > 0 {
        est_turns_needed / (rem_turns as f32)
    } else {
        2.0
    };
    let pace_tight = pace_ratio >= 0.68 || rem_turns <= finish_buffer + 2;

    // Resource-adaptive HP shadow price (high when 0 items/healers, moderate with deep heal pool)
    let sustain_depth = (total_team_hp_items as f32)
        + if has_area_heal { 6.0 } else { 0.0 }
        + if has_band_unit { 4.0 } else { 0.0 };
    let hp_shadow_price = (9_500.0 - sustain_depth * 220.0).clamp(6_200.0, 9_500.0);

    // HARD STRATEGIC GATE FOR SAFE_FARM (Method 2 core principle: NEVER interfere during active combat!)
    let boss_on_rec = boss_slot != NONE
        && on_recovery_terrain(
            st,
            sim.units[boss_slot as usize].x as usize,
            sim.units[boss_slot as usize].y as usize,
        );
    let sb_no_counter = sandbag_slot != NONE && {
        let sc = sim.officer_of(sandbag_slot).cls;
        sc == CLASS_BAND || sc == CLASS_SUPPLY || sc == 17 || (3..=5).contains(&sc)
    };
    let mut ending_duel_sb_turns = 99i32;
    if sandbag_slot != NONE {
        for d in &inp.duels {
            let ends_here = d.ends_battle || (d.is_defect && enemy_slots.len() <= 2);
            if ends_here
                && d.enemy_slot == sandbag_slot
                && sim.units[d.ally_slot as usize].status == status::FIELD
            {
                let au = &sim.units[d.ally_slot as usize];
                let eu = &sim.units[d.enemy_slot as usize];
                let dist = manhattan(au.x as usize, au.y as usize, eu.x as usize, eu.y as usize) as i32;
                let mp = (move_points(sim.officer_of(d.ally_slot), &st.items) as i32).max(2);
                let t = (dist + mp - 1) / mp + 2;
                if t < ending_duel_sb_turns {
                    ending_duel_sb_turns = t;
                }
            }
        }
    }
    let has_ending_duel_sb = ending_duel_sb_turns < 99;
    let has_ranged_or_ctrl = our_slots.iter().any(|&os| {
        let o = sim.officer_of(os);
        let u = &sim.units[os as usize];
        if CLASS_RANGE[o.cls as usize] >= 2 && o.cls != CLASS_BAND && o.cls != CLASS_SUPPLY {
            return true;
        }
        let mut cbuf = [0u8; TACTIC_COUNT];
        let clen = castable_tactics_into(o, u.mp, &st.learn, &mut cbuf);
        cbuf[..clen].iter().any(|&t| (15..=35).contains(&t))
    });
    let has_zero_item_farm = !all_rec_coords.is_empty()
        || has_heal_tactic
        || has_band_unit
        || has_area_heal
        || has_ranged_or_ctrl
        || sb_no_counter
        || has_ending_duel_sb;
    let has_farm_sustain = total_team_hp_items >= 1 || has_zero_item_farm;
    let hard_rec_boss_sb = sandbag_slot != NONE
        && sandbag_slot == boss_slot
        && boss_on_rec
        && !has_ending_duel_sb
        && sim.units[boss_slot as usize].mode == ai_mode::HOLD
        && max_hp(sim.officer_of(boss_slot)) >= 1200;
    let farm_min_rem = if has_ending_duel_sb && enemy_slots.len() <= 2 {
        (ending_duel_sb_turns + 2).clamp(4, 12)
    } else if hard_rec_boss_sb && our_slots.len() >= 5 {
        finish_buffer + 2
    } else {
        finish_buffer + if hard_rec_boss_sb { 6 } else { 3 }
    };
    let single_sb_with_rec = enemy_slots.len() == 1 && !all_rec_coords.is_empty();
    let safe_farm_allowed = inp.allow_farm_now
        && (!pace_tight || (!inp.rout_victory_only && boss_slot != NONE))
        && !npc_threatens_boss
        && !has_victory_switches
        && has_farm_sustain
        && sandbag_slot != NONE
        && rem_turns > farm_min_rem
        && avg_squad_hp_ratio >= (if single_sb_with_rec { 0.35 } else { 0.45 })
        && vip_hp_ratio >= (if single_sb_with_rec { 0.40 } else { 0.55 });
    let hold_boss_cleanup = nearby_charging_enemies == 0
        && !enemy_slots.is_empty()
        && ((boss_slot != NONE
            && !inp.rout_victory_only
            && (rem_turns <= finish_buffer + 14
                || (enemy_slots.len() <= 6 && our_slots.len() >= enemy_slots.len() + 1)))
            || (inp.rout_victory_only
                && enemy_slots.len() <= 3
                && (rem_turns <= finish_buffer + 14 || our_slots.len() >= enemy_slots.len() + 1)));

    // Snapshot totals for TurnDelta measurement
    let init_enemy_hp: i32 = enemy_slots.iter().map(|&es| sim.officer_of(es).hp as i32).sum();
    let mut init_progress_sum = 0i32;
    let mut init_unit_dist = [0xffffu16; PLAYER_SLOTS];
    let exclude_vip_prog = our_slots.len() >= 2 && !enemy_slots.is_empty();
    if let Some(ref pm) = progress_map {
        for &os in &our_slots {
            let ou = &sim.units[os as usize];
            let d = pm[ou.y as usize * w + ou.x as usize];
            init_unit_dist[os as usize] = d;
            let is_v = ((vip_mask >> os) & 1) != 0;
            if d < 0xffff && !(exclude_vip_prog && is_v) {
                init_progress_sum += d as i32;
            }
        }
    }
    let mut init_unit_exp = [0i32; PLAYER_SLOTS];
    for &os in &our_slots {
        let o = sim.officer_of(os);
        init_unit_exp[os as usize] = (o.level as i32) * 100 + (o.exp as i32);
    }

    // Automatic Map Choke-Point / Low-Frontage Geometry (zero hardcoding!)
    // Computes passable 4-neighbor count (`frontage`) for every tile and detects defensive choke tiles
    // near our squad (frontage <= 2 OR terrain_defence >= 15/recovery terrain within 1..=10 tiles of our squad).
    let mut frontage = vec![4u8; n];
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let idx = row + x;
            if move_cost(0, sim.terrain_idx(st, idx)) >= 100 {
                frontage[idx] = 0;
                continue;
            }
            let mut cnt = 0u8;
            for dir in 0..4usize {
                if let Some((nx, ny)) = neighbour(st, x, y, dir) {
                    if move_cost(0, sim.terrain_at(st, nx, ny)) < 100 {
                        cnt += 1;
                    }
                }
            }
            frontage[idx] = cnt;
        }
    }
    let mut choke_coords: Vec<(usize, usize)> = Vec::new();
    if !our_slots.is_empty() && !enemy_slots.is_empty() {
        let (mut ox_sum, mut oy_sum) = (0usize, 0usize);
        for &os in &our_slots {
            ox_sum += sim.units[os as usize].x as usize;
            oy_sum += sim.units[os as usize].y as usize;
        }
        let ocx = ox_sum / our_slots.len();
        let ocy = oy_sum / our_slots.len();
        let (mut ex_sum, mut ey_sum) = (0usize, 0usize);
        for &es in &enemy_slots {
            ex_sum += sim.units[es as usize].x as usize;
            ey_sum += sim.units[es as usize].y as usize;
        }
        let ecx = ex_sum / enemy_slots.len();
        let ecy = ey_sum / enemy_slots.len();
        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                let idx = row + x;
                let f = frontage[idx];
                if f == 0 {
                    continue;
                }
                let t = sim.terrain_idx(st, idx);
                let tdef = terrain_defence(t);
                let is_rec = crate::engine::ai::on_recovery_terrain_sim(st, sim, x, y);
                let is_choke = (f <= 2 && tdef >= 10) || is_rec;
                if !is_choke {
                    continue;
                }
                let d_our = manhattan(x, y, ocx, ocy);
                let d_foe = manhattan(x, y, ecx, ecy);
                if d_our <= 8 && d_our <= d_foe + 2 {
                    choke_coords.push((x, y));
                }
            }
        }
    }

    // Automatic Isolated-VIP Split-Army Detection:
    // Only trigger RegroupVip when VIP is genuinely isolated (< 3 allies within 4 tiles),
    // median non-VIP distance to VIP >= 10, AND enemies are actively charging!
    // Never pull a split army backward on passive garrison maps where VIP is already safe.
    let mut split_army = false;
    if nearby_charging_enemies >= 2
        && our_slots.len() >= 4
        && inp.leader_slot != NONE
        && sim.units[inp.leader_slot as usize].status == status::FIELD
    {
        let lu = &sim.units[inp.leader_slot as usize];
        let mut dists: Vec<usize> = Vec::with_capacity(our_slots.len());
        let mut near_vip = 0usize;
        for &os in &our_slots {
            if os == inp.leader_slot {
                continue;
            }
            let ou = &sim.units[os as usize];
            let d = manhattan(ou.x as usize, ou.y as usize, lu.x as usize, lu.y as usize);
            if d <= 4 {
                near_vip += 1;
            }
            dists.push(d);
        }
        if !dists.is_empty() && near_vip < 3 {
            dists.sort_unstable();
            let median = dists[dists.len() / 2];
            if median >= 10 {
                split_army = true;
            }
        }
    }

    let mut dir_duel_map: Option<Vec<u16>> = None;
    let mut dir_duel_target_xy: Option<(u8, u8)> = None;
    if inp.directive.active
        && inp.directive.win_method == 2
        && inp.directive.duel_actor_slot != NONE
        && inp.directive.duel_target_slot != NONE
        && (inp.directive.duel_actor_slot as usize) < PLAYER_SLOTS
        && (inp.directive.duel_target_slot as usize) < UNIT_SLOTS
    {
        let au = &sim.units[inp.directive.duel_actor_slot as usize];
        let tu = &sim.units[inp.directive.duel_target_slot as usize];
        if au.status == status::FIELD && tu.status == status::FIELD {
            let dmt = sim.move_type_of(au);
            let tx = tu.x as usize;
            let ty = tu.y as usize;
            let mut adj: Vec<(usize, usize)> = Vec::with_capacity(4);
            for (dx, dy) in [(0isize, -1isize), (0, 1), (-1, 0), (1, 0)] {
                let nx = tx as isize + dx;
                let ny = ty as isize + dy;
                if nx >= 0 && ny >= 0 && (nx as usize) < w && (ny as usize) < h {
                    let nxu = nx as usize;
                    let nyu = ny as usize;
                    if move_cost(dmt, sim.terrain_at(st, nxu, nyu)) < 100 {
                        adj.push((nxu, nyu));
                    }
                }
            }
            if adj.is_empty() {
                adj.push((tx, ty));
            }
            let mut dm = distance_map_to_with_overrides(st, &sim.terrain_overrides, &adj, dmt, false, None);
            if dm[au.y as usize * w + au.x as usize] == 0xffff {
                dm = distance_map_to_with_overrides(st, &sim.terrain_overrides, &adj, dmt, true, None);
            }
            dir_duel_map = Some(dm);
            dir_duel_target_xy = Some((tu.x, tu.y));
        }
    }

    BattleCtx {
        rem_turns,
        finish_buffer,
        pace_ratio,
        pace_tight,
        vip_mask,
        leader_slot: inp.leader_slot,
        boss_slot,
        sandbag_slot,
        boss_actively_charging,
        boss_on_rec,
        hold_boss_cleanup,
        npc_threatens_boss,
        nearby_enemies,
        nearby_charging_enemies,
        total_team_hp_items,
        has_band_unit,
        has_area_heal,
        has_heal_tactic,
        avg_squad_hp_ratio,
        hp_shadow_price,
        safe_farm_allowed,
        escape_reachable,
        escape_turns_needed,
        all_rec_coords,
        frontage,
        choke_coords,
        split_army,
        escape_cells,
        ambush_cells,
        ambush_threat,
        rein_threat,
        victory_switch_mask,
        all_switch_mask,
        has_victory_switches,
        has_area_ambushes,
        all_enemies_in_ambush,
        non_ambush_reachable,
        vip_hp_ratio,
        progress_map,
        escape_map,
        dir_duel_map,
        dir_duel_target_xy,
        tracked_ours: our_slots,
        actable_ours_count,
        init_enemy_count: enemy_slots.len(),
        init_enemy_hp,
        init_boss_hp,
        init_progress_sum,
        init_unit_dist,
        init_escape_dist,
        init_unit_exp,
    }
}

/// Exact topological execution-order resolver for Classic DOS Format v3 legality:
/// Ensures vacate-chains execute strictly before movers onto vacated tiles, and rejects collisions/cycles.
pub fn resolve_execution_order(
    st: &StaticData,
    sim: &SimState,
    actions: &[DirectAction],
) -> Option<Vec<DirectAction>> {
    let n = actions.len();
    if n <= 1 {
        return Some(actions.to_vec());
    }
    let w = st.width;
    let h = st.height;
    let mut slot_to_idx = [NONE; PLAYER_SLOTS];
    let mut dest_keys = [0usize; PLAYER_SLOTS];
    let mut start_keys = [0usize; PLAYER_SLOTS];

    for (i, a) in actions.iter().enumerate() {
        let s = a.slot as usize;
        if s >= PLAYER_SLOTS || slot_to_idx[s] != NONE {
            return None;
        }
        let dx = a.dest_x as usize;
        let dy = a.dest_y as usize;
        if dx >= w || dy >= h {
            return None;
        }
        let u = &sim.units[s];
        if u.status != status::FIELD {
            return None;
        }
        let dk = dy * w + dx;
        for j in 0..i {
            if dest_keys[j] == dk {
                return None;
            }
        }
        slot_to_idx[s] = i as u8;
        dest_keys[i] = dk;
        start_keys[i] = u.y as usize * w + u.x as usize;
    }

    let mut adj = [[false; PLAYER_SLOTS]; PLAYER_SLOTS];
    let mut indeg = [0u8; PLAYER_SLOTS];

    // Hard vacate edges: if unit i moves onto unit occ's starting tile, occ MUST act before i
    for i in 0..n {
        if dest_keys[i] == start_keys[i] {
            continue;
        }
        let occ = sim.unit_at[dest_keys[i]];
        if occ == NONE || occ == actions[i].slot {
            continue;
        }
        if (occ as usize) >= PLAYER_SLOTS {
            return None;
        }
        let oi = slot_to_idx[occ as usize];
        if oi == NONE {
            return None; // stationary/unacted ally blocking destination
        }
        let oi = oi as usize;
        if dest_keys[oi] == start_keys[oi] {
            return None; // occupant not vacating
        }
        if !adj[oi][i] {
            adj[oi][i] = true;
            indeg[i] += 1;
        }
    }

    // Soft ordering preference: preserve original order / healers & attackers nicely using Kahn's algorithm
    let mut out = Vec::with_capacity(n);
    let mut done = [false; PLAYER_SLOTS];
    for _ in 0..n {
        let mut pick = None;
        for i in 0..n {
            if !done[i] && indeg[i] == 0 {
                pick = Some(i);
                break;
            }
        }
        let u = pick?;
        done[u] = true;
        out.push(actions[u]);
        for v in 0..n {
            if adj[u][v] {
                indeg[v] -= 1;
            }
        }
    }
    Some(out)
}

/// Reorders a valid turn plan so battle-ending actions (stepping onto an exit, triggering an ending duel,
/// or finishing the victory boss) execute LAST whenever vacate dependencies permit, letting all other allies
/// collect final-turn attack/tactic/book/treasure EXP first.
pub fn defer_battle_ending_actions(
    inp: &PlannerInput,
    sim: &SimState,
    ctx: &BattleCtx,
    actions: &[DirectAction],
) -> Vec<DirectAction> {
    if actions.len() <= 1 {
        return actions.to_vec();
    }
    let is_ending = |a: &DirectAction| -> bool {
        if !inp.escape_coords.is_empty()
            && ctx.can_trigger_exit(inp, a.slot)
            && inp.escape_coords.iter().any(|&(ex, ey)| ex == a.dest_x && ey == a.dest_y)
        {
            return true;
        }
        for d in &inp.duels {
            if d.ends_battle
                && d.ally_slot == a.slot
                && sim.units[d.enemy_slot as usize].status == status::FIELD
            {
                let eu = &sim.units[d.enemy_slot as usize];
                if manhattan(a.dest_x as usize, a.dest_y as usize, eu.x as usize, eu.y as usize) == 1 {
                    return true;
                }
            }
        }
        false
    };
    let mut normal: Vec<DirectAction> = Vec::with_capacity(actions.len());
    let mut ending: Vec<DirectAction> = Vec::new();
    for &a in actions {
        if is_ending(&a) {
            ending.push(a);
        } else {
            normal.push(a);
        }
    }
    if ending.is_empty() || normal.is_empty() {
        return actions.to_vec();
    }
    normal.extend(ending);
    resolve_execution_order(&inp.st, sim, &normal).unwrap_or_else(|| actions.to_vec())
}

