//! Zero-dependency binary wire protocol for WASM/native FFI (JS <-> Rust).
//! Little-endian, compact (~3-6 KB per turn), zero JSON/string overhead!

use crate::engine::ai::{action_order, ai_take_turn, execute_direct_unit, AiScratch};
use crate::engine::combat::unit_leaves;
use crate::engine::hex::{SimState, StaticData};
use crate::engine::rules::{next_weather, Rng};
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::nnue;
use crate::planner::playout::{run_full_battle_playout, PlayoutMode, PlayoutResult, PlayoutWorkspace};
use crate::planner::sim::RolloutState;

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    fn u8(&mut self) -> Option<u8> {
        let v = *self.buf.get(self.pos)?;
        self.pos += 1;
        Some(v)
    }
    fn u16(&mut self) -> Option<u16> {
        let lo = self.u8()? as u16;
        let hi = self.u8()? as u16;
        Some(lo | (hi << 8))
    }
    fn u32(&mut self) -> Option<u32> {
        let b0 = self.u8()? as u32;
        let b1 = self.u8()? as u32;
        let b2 = self.u8()? as u32;
        let b3 = self.u8()? as u32;
        Some(b0 | (b1 << 8) | (b2 << 16) | (b3 << 24))
    }
    fn f32(&mut self) -> Option<f32> {
        Some(f32::from_bits(self.u32()?))
    }
    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.pos + n > self.buf.len() {
            return None;
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Some(s)
    }
}

pub fn decode_planner_input(buf: &[u8]) -> Option<PlannerInput> {
    let mut r = Reader::new(buf);
    let version = r.u8()?;
    if version != 1 {
        return None;
    }
    let map_id = r.u16()?;
    let turn = r.u16()?;
    let turn_limit = r.u16()?;
    let width = r.u8()? as usize;
    let height = r.u8()? as usize;
    let leader_slot = r.u8()?;
    let boss_slot = r.u8()?;
    let weather = r.u8()?;
    let flags = r.u8()?;
    let closeup = (flags & 1) != 0;
    let rout_victory_only = (flags & 2) != 0;
    let any_ally_exit = (flags & 4) != 0;
    let has_multiple_victory = (flags & 8) != 0;
    let allow_farm_now = (flags & 16) != 0;
    let preferred_victory = r.u8()?;
    let controllable_mask = r.u16()?;
    let rng_seed = r.u32()?;

    let terrain = r.bytes(width * height)?.to_vec();
    let learn = r.bytes(TACTIC_COUNT * CLASS_COUNT)?.to_vec();

    let mut items = [ItemInfo::default(); 256];
    for item in &mut items {
        item.value = r.u8()?;
        item.item_type = r.u8()?;
    }

    let mut exp_weights = [1.0f32; PLAYER_SLOTS];
    for w in &mut exp_weights {
        *w = r.f32()?;
    }

    // 45 units (14 bytes each)
    let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
    for u in &mut units {
        u.officer = r.u16()?;
        u.slot = r.u8()?;
        u.x = r.u8()?;
        u.y = r.u8()?;
        u.target = r.u8()?;
        u.tx = r.u8()?;
        u.ty = r.u8()?;
        u.order = r.u8()?;
        u.status = r.u8()?;
        u.flags = r.u8()?;
        u.mode = r.u8()?;
        u.morale = r.u8()?;
        u.mp = r.u8()?;
    }

    let officer_cnt = r.u16()? as usize;
    let mut officers = Vec::with_capacity(officer_cnt);
    let mut officer_ids = Vec::with_capacity(officer_cnt);
    for _ in 0..officer_cnt {
        let oid = r.u16()?;
        let lead = r.u8()?;
        let force = r.u8()?;
        let intel = r.u8()?;
        let hp = r.u16()?;
        let cls = r.u8()?;
        let level = r.u8()?;
        let exp = r.u8()?;
        let mut o_items = [NONE; 8];
        o_items.copy_from_slice(r.bytes(8)?);
        officer_ids.push(oid);
        officers.push(Officer { lead, force, intel, hp, cls, level, exp, items: o_items });
    }

    // VIP officer IDs
    let vip_cnt = r.u8()? as usize;
    let mut vip_officer_ids = Vec::with_capacity(vip_cnt);
    for _ in 0..vip_cnt {
        vip_officer_ids.push(r.u16()?);
    }

    // Escape coords
    let esc_cnt = r.u8()? as usize;
    let mut escape_coords = Vec::with_capacity(esc_cnt);
    for _ in 0..esc_cnt {
        escape_coords.push((r.u8()?, r.u8()?));
    }

    // Duels
    let duel_cnt = r.u8()? as usize;
    let mut duels = Vec::with_capacity(duel_cnt);
    for _ in 0..duel_cnt {
        let ally_slot = r.u8()?;
        let enemy_slot = r.u8()?;
        let df = r.u8()?;
        duels.push(DuelInfo {
            ally_slot,
            enemy_slot,
            ends_battle: (df & 1) != 0,
            is_defect: (df & 2) != 0,
            is_map_unlock: (df & 4) != 0,
            gives_duel_exp: (df & 8) != 0,
            priority: (df & 16) != 0,
            map_chips: Vec::new(),
            routs_slots: Vec::new(),
        });
    }

    // Treasures / switches (bit 0 = is_switch, bit 1 = is_victory_switch)
    let tr_cnt = r.u8()? as usize;
    let mut treasures = Vec::with_capacity(tr_cnt);
    for _ in 0..tr_cnt {
        let x = r.u8()?;
        let y = r.u8()?;
        let who_officer = r.u16()?;
        let sw_flags = r.u8()?;
        let is_switch = (sw_flags & 1) != 0;
        let is_victory_switch = (sw_flags & 2) != 0;
        treasures.push(TreasureInfo {
            x,
            y,
            who_officer,
            is_switch,
            is_victory_switch,
            map_chips: Vec::new(),
            spawn_count: 0,
            spawn_coords: Vec::new(),
            spawn_slots: Vec::new(),
        });
    }

    // Ambushes
    let amb_cnt = r.u8()? as usize;
    let mut ambushes = Vec::with_capacity(amb_cnt);
    for _ in 0..amb_cnt {
        let x1 = r.u8()?;
        let y1 = r.u8()?;
        let x2 = r.u8()?;
        let y2 = r.u8()?;
        let officer = r.u16()?;
        let spawn_count = r.u8()?;
        ambushes.push(AmbushInfo {
            x1,
            y1,
            x2,
            y2,
            officer,
            spawn_count,
            spawn_coords: Vec::new(),
            spawn_slots: Vec::new(),
            wakeups: Vec::new(),
            effect_flags: 0,
        });
    }

    // Turn reinforcements
    let rein_cnt = r.u8()? as usize;
    let mut turn_reinforcements = Vec::with_capacity(rein_cnt);
    for _ in 0..rein_cnt {
        let turn_r = r.u8()?;
        let spawn_count = r.u8()?;
        let cc = r.u8()? as usize;
        let mut spawn_coords = Vec::with_capacity(cc);
        for _ in 0..cc {
            spawn_coords.push((r.u8()?, r.u8()?));
        }
        turn_reinforcements.push(ReinInfo {
            turn: turn_r,
            spawn_count,
            spawn_coords,
            spawn_slots: Vec::new(),
            wakeups: Vec::new(),
            effect_flags: 0,
        });
    }

    let exit_actor_mask = r.u16().unwrap_or(0);

    // Optional Forward Model v2 extension (magic 0x5646)
    if r.u16() == Some(0x5646) {
        for tr in &mut treasures {
            if let Some(cn) = r.u8() {
                let mut chips = Vec::with_capacity(cn as usize);
                for _ in 0..cn {
                    if let (Some(cx), Some(cy), Some(ct)) = (r.u8(), r.u8(), r.u8()) {
                        chips.push((cx, cy, ct));
                    }
                }
                tr.map_chips = chips;
            }
        }
        for az in &mut ambushes {
            if let (Some(sc), Some(cc)) = (r.u8(), r.u8()) {
                az.spawn_count = sc;
                let mut coords = Vec::with_capacity(cc as usize);
                for _ in 0..cc {
                    if let (Some(sx), Some(sy)) = (r.u8(), r.u8()) {
                        coords.push((sx, sy));
                    }
                }
                az.spawn_coords = coords;
            }
        }
    }

    // Optional Forward Model v3 extension (magic 0x5647): survive_victory_turn, npc_exits, exact SET_AI wakeups!
    let mut survive_victory_turn = 0u8;
    let mut npc_exits: Vec<NpcExit> = Vec::new();
    if r.u16() == Some(0x5647) {
        survive_victory_turn = r.u8().unwrap_or(0);
        if let Some(ne_cnt) = r.u8() {
            npc_exits.reserve(ne_cnt as usize);
            for _ in 0..ne_cnt {
                if let (Some(slot), Some(x1), Some(y1), Some(x2), Some(y2)) = (r.u8(), r.u8(), r.u8(), r.u8(), r.u8()) {
                    npc_exits.push(NpcExit { slot, x1, y1, x2, y2 });
                }
            }
        }
        let read_wakeups = |rd: &mut Reader<'_>| -> Vec<WakeupAction> {
            let Some(wn) = rd.u8() else { return Vec::new() };
            let mut out = Vec::with_capacity(wn as usize);
            for _ in 0..wn {
                if let (Some(slot), Some(mode), Some(tx), Some(ty), Some(target_slot)) =
                    (rd.u8(), rd.u8(), rd.u8(), rd.u8(), rd.u8())
                {
                    out.push(WakeupAction { slot, mode, tx, ty, target_slot });
                }
            }
            out
        };
        for rein in &mut turn_reinforcements {
            rein.wakeups = read_wakeups(&mut r);
        }
        for az in &mut ambushes {
            az.wakeups = read_wakeups(&mut r);
        }
    }

    // Optional Forward Model v4 extension (magic 0x5648): per-duel unlocks_map flag & exact MAP_CHIP terrain overrides!
    if r.u16() == Some(0x5648) {
        for d in &mut duels {
            if let (Some(um), Some(cn)) = (r.u8(), r.u8()) {
                if um != 0 {
                    d.is_map_unlock = true;
                }
                let mut chips = Vec::with_capacity(cn as usize);
                for _ in 0..cn {
                    if let (Some(cx), Some(cy), Some(ct)) = (r.u8(), r.u8(), r.u8()) {
                        chips.push((cx, cy, ct));
                    }
                }
                d.map_chips = chips;
            }
        }
    }

    // Optional Forward Model v5 extension (magic 0x5649): exact HALVE (HP/morale), victory-switch expiry, & MAP_CHIP switch spawns!
    if r.u16() == Some(0x5649) {
        for rein in &mut turn_reinforcements {
            if let Some(ef) = r.u8() {
                rein.effect_flags = ef;
            }
        }
        for az in &mut ambushes {
            if let Some(ef) = r.u8() {
                az.effect_flags = ef;
            }
        }
        for tr in &mut treasures {
            if let (Some(sc), Some(cc)) = (r.u8(), r.u8()) {
                tr.spawn_count = sc;
                let mut coords = Vec::with_capacity(cc as usize);
                for _ in 0..cc {
                    if let (Some(sx), Some(sy)) = (r.u8(), r.u8()) {
                        coords.push((sx, sy));
                    }
                }
                tr.spawn_coords = coords;
            }
        }
    }

    // Optional Forward Model v6 extension (magic 0x564A): exact Status.Reserve spawn slots & duel multi-rout REMOVE slots!
    if r.u16() == Some(0x564a) {
        let read_slots = |rd: &mut Reader<'_>| -> Vec<u8> {
            let Some(n) = rd.u8() else { return Vec::new() };
            let mut out = Vec::with_capacity(n as usize);
            for _ in 0..n {
                if let Some(s) = rd.u8() {
                    out.push(s);
                }
            }
            out
        };
        for rein in &mut turn_reinforcements {
            rein.spawn_slots = read_slots(&mut r);
        }
        for az in &mut ambushes {
            az.spawn_slots = read_slots(&mut r);
        }
        for tr in &mut treasures {
            tr.spawn_slots = read_slots(&mut r);
        }
        for d in &mut duels {
            d.routs_slots = read_slots(&mut r);
        }
    }

    // Optional Forward Model v7 extension (magic 0x564B): exact DATA kind=4 team victory EXP bonuses (exit vs combat)!
    let mut exit_bonus_exp = 0u16;
    let mut combat_bonus_exp = 0u16;
    if r.u16() == Some(0x564b) {
        exit_bonus_exp = r.u16().unwrap_or(0);
        combat_bonus_exp = r.u16().unwrap_or(0);
    }

    // Optional Forward Model v8 extension (magic 0x564C): LLM StrategicDirective directly injected into Rust search!
    let mut directive = LlmDirective::default();
    let mut eff_preferred_victory = preferred_victory;
    let mut eff_allow_farm_now = allow_farm_now;
    if r.u16() == Some(0x564c) {
        if let (
            Some(phase),
            Some(win_method),
            Some(d_flags),
            Some(closeout_turn),
            Some(sandbag_slot),
            Some(sandbag_rec_x),
            Some(sandbag_rec_y),
            Some(duel_actor_slot),
            Some(duel_target_slot),
            Some(advance_anchor_x),
            Some(advance_anchor_y),
            Some(focus_mask),
            Some(keep_alive_mask),
            Some(ranks_slice),
        ) = (
            r.u8(),
            r.u8(),
            r.u8(),
            r.u16(),
            r.u8(),
            r.u8(),
            r.u8(),
            r.u8(),
            r.u8(),
            r.u8(),
            r.u8(),
            r.u32(),
            r.u32(),
            r.bytes(PLAYER_SLOTS),
        ) {
            let mut kill_prio_rank = [NONE; PLAYER_SLOTS];
            kill_prio_rank.copy_from_slice(ranks_slice);
            directive = LlmDirective {
                active: true,
                phase,
                win_method,
                flags: d_flags,
                closeout_turn,
                sandbag_slot,
                sandbag_rec_x,
                sandbag_rec_y,
                duel_actor_slot,
                duel_target_slot,
                advance_anchor_x,
                advance_anchor_y,
                focus_mask,
                keep_alive_mask,
                kill_prio_rank,
            };
            // Propagate top-6 LLM kill_priority_slots into Rust's exp_weights without lifting non-cohort benchwarmers!
            for s in 0..PLAYER_SLOTS {
                let rk = kill_prio_rank[s];
                if rk < 6 {
                    let boost = match rk {
                        0 => 4.2,
                        1 => 3.8,
                        2 => 3.5,
                        3 => 3.1,
                        4 => 2.8,
                        _ => 2.5,
                    };
                    if exp_weights[s] >= 0.65 {
                        exp_weights[s] = exp_weights[s].max(boost);
                    }
                }
            }
            if directive.win_method == 1 && directive.is_closeout(turn.saturating_add(1)) {
                eff_preferred_victory = 1;
            }
            if directive.phase == 1 || directive.phase == 2 {
                eff_allow_farm_now = true;
            }
        }
    }

    let st = StaticData {
        width,
        height,
        terrain,
        learn,
        items,
        officer_ids,
        controllable_mask,
        closeup,
    };
    let mut sim = SimState {
        units,
        officers,
        unit_at: vec![NONE; width * height],
        rng: Rng::new(rng_seed),
        weather,
        terrain_overrides: Vec::new(),
    };
    sim.rebuild_unit_map(&st);

    // Filter out impassable terrain (e.g. solid castle walls) inside rectangular `unitInArea`
    // escape boxes! `distance_map_to_with_overrides` seeds every goal at dist=0 and expands
    // outward even from impassable tiles (`step_from == 0xff`), so leaving wall tiles inside
    // `escape_coords` lures exiting VIPs straight into solid walls beside the real gate.
    if escape_coords.len() > 1 {
        let mut exit_mts: Vec<usize> = Vec::new();
        let is_active_ally = |s: usize| -> bool {
            let u = &sim.units[s];
            u.status == status::FIELD && (u.officer as usize) < sim.officers.len()
        };
        if exit_actor_mask != 0 {
            for s in 0..PLAYER_SLOTS {
                if (exit_actor_mask & (1u16 << s)) != 0 && is_active_ally(s) {
                    let mt = sim.move_type_of(&sim.units[s]);
                    if !exit_mts.contains(&mt) {
                        exit_mts.push(mt);
                    }
                }
            }
        } else if any_ally_exit {
            for s in 0..PLAYER_SLOTS {
                if is_active_ally(s) {
                    let mt = sim.move_type_of(&sim.units[s]);
                    if !exit_mts.contains(&mt) {
                        exit_mts.push(mt);
                    }
                }
            }
        } else if (leader_slot as usize) < PLAYER_SLOTS && is_active_ally(leader_slot as usize) {
            exit_mts.push(sim.move_type_of(&sim.units[leader_slot as usize]));
        }
        if exit_mts.is_empty() {
            exit_mts.push(0);
        }
        let filtered: Vec<(u8, u8)> = escape_coords
            .iter()
            .copied()
            .filter(|&(ex, ey)| {
                let (ux, uy) = (ex as usize, ey as usize);
                if ux >= st.width || uy >= st.height {
                    return false;
                }
                let terr = sim.terrain_at(&st, ux, uy);
                if exit_mts.iter().any(|&mt| move_cost(mt, terr) < 100) {
                    return true;
                }
                treasures.iter().any(|tr| tr.map_chips.iter().any(|&(mx, my, _)| mx == ex && my == ey))
                    || duels.iter().any(|d| d.map_chips.iter().any(|&(mx, my, _)| mx == ex && my == ey))
            })
            .collect();
        if !filtered.is_empty() {
            escape_coords = filtered;
        }
    }

    Some(PlannerInput {
        map_id,
        turn,
        turn_limit,
        leader_slot,
        boss_slot,
        preferred_victory: eff_preferred_victory,
        rout_victory_only,
        any_ally_exit,
        exit_actor_mask,
        has_multiple_victory,
        allow_farm_now: eff_allow_farm_now,
        exit_bonus_exp,
        combat_bonus_exp,
        survive_victory_turn,
        npc_exits,
        vip_officer_ids,
        escape_coords,
        duels,
        treasures,
        ambushes,
        turn_reinforcements,
        exp_weights,
        directive,
        st,
        sim,
    })
}

pub fn encode_planner_output(out: &PlannerOutput, dst: &mut [u8]) -> usize {
    let needed = 12 + out.actions.len() * 6;
    if dst.len() < needed {
        return 0;
    }
    dst[0] = out.phase as u8;
    dst[1] = out.macro_dir as u8;
    dst[2] = out.style as u8;
    dst[3] = out.sandbag_slot;
    let exp_b = out.expected_exp.to_le_bytes();
    dst[4..8].copy_from_slice(&exp_b);
    dst[8] = out.win_rate_pct;
    dst[9] = out.actions.len() as u8;
    let sims_b = (out.sims_run.min(0xffff) as u16).to_le_bytes();
    dst[10..12].copy_from_slice(&sims_b);
    let mut off = 12;
    for a in &out.actions {
        dst[off] = a.slot;
        dst[off + 1] = a.dest_x;
        dst[off + 2] = a.dest_y;
        dst[off + 3] = a.kind as u8;
        dst[off + 4] = a.id;
        dst[off + 5] = a.target;
        off += 6;
    }
    off
}

/// Parity helper: runs 1 player DirectAction list + 1 full enemy AI phase on decoded PlannerInput
/// and writes back exact post-state (rng_seed, all 45 units x/y/status/flags/morale/mp, officer hp/lv/exp)
/// so TS parity tests can assert 100.000% bit-exact MAIN.EXE parity!
pub fn run_parity_step(inp_bytes: &[u8], act_bytes: &[u8], out_buf: &mut [u8]) -> usize {
    let Some(mut inp) = decode_planner_input(inp_bytes) else {
        return 0;
    };
    let mut sc = AiScratch::new(inp.st.width * inp.st.height);
    let hdr = if !act_bytes.is_empty() { act_bytes[0] } else { 0 };
    let full_turn = (hdr & 0x80) != 0;
    let n_acts = (hdr & 0x7f) as usize;
    let mut handled_mask: u16 = 0;
    for i in 0..n_acts {
        let o = 1 + i * 6;
        if o + 6 > act_bytes.len() {
            break;
        }
        let kind = match act_bytes[o + 3] {
            0 => DirectKind::Wait,
            1 => DirectKind::Attack,
            2 => DirectKind::Tactic,
            3 => DirectKind::Item,
            4 => DirectKind::Pass,
            _ => DirectKind::Auto,
        };
        let act = DirectAction {
            slot: act_bytes[o],
            dest_x: act_bytes[o + 1],
            dest_y: act_bytes[o + 2],
            kind,
            id: act_bytes[o + 4],
            target: act_bytes[o + 5],
        };
        let (ok, left) = execute_direct_unit(&inp.st, &mut inp.sim, &mut sc, &act);
        if ok {
            if (act.slot as usize) < PLAYER_SLOTS {
                handled_mask |= 1u16 << act.slot;
            }
            for &ls in left.as_slice() {
                unit_leaves(&inp.st, &mut inp.sim, ls);
            }
        }
    }
    // Pass 0 unlisted allied NPCs (e.g., 공손찬/조조/손견/도겸) in ascending slot order (aiblob.asm .fill_rest)
    for s in 0..PLAYER_SLOTS {
        if (handled_mask & (1u16 << s)) != 0 {
            continue;
        }
        let u = inp.sim.units[s];
        if u.status != status::FIELD
            || u.mode == ai_mode::PLAYER
            || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
        {
            continue;
        }
        let (_, left) = ai_take_turn(&inp.st, &mut inp.sim, &mut sc, s as u8);
        for &ls in left.as_slice() {
            unit_leaves(&inp.st, &mut inp.sim, ls);
        }
    }
    // Pass 1 Prep (1cb6:3f5c..3f7d): exact 30-slot enemy regen + tryCure
    crate::planner::sim::run_side_turn_start(&inp.st, &mut inp.sim, false);
    // Run exact enemy AI phase via action_order(false) + ai_take_turn
    let mut order = [0u8; 30];
    let n_ord = action_order(&inp.st, &mut inp.sim, false, &mut order);
    for i in 0..n_ord {
        let s = order[i];
        if inp.sim.units[s as usize].status != status::FIELD {
            continue;
        }
        let (_, left) = ai_take_turn(&inp.st, &mut inp.sim, &mut sc, s);
        for &ls in left.as_slice() {
            unit_leaves(&inp.st, &mut inp.sim, ls);
        }
    }
    if full_turn {
        // Next turn start: 1cb6:4cac nextWeather -> 1cb6:3db2 clear + 15-slot player regen -> 1cb6:458b player tryCure
        inp.sim.weather = next_weather(&mut inp.sim.rng, inp.sim.weather);
        crate::planner::sim::run_side_turn_start(&inp.st, &mut inp.sim, true);
    }

    // Encode post-state: 4B seed + 45*6B unit(x,y,status,flags,morale,mp) + 2B off_cnt + off_cnt*4B(hp:u16,lv:u8,exp:u8)
    let needed = 4 + UNIT_SLOTS * 6 + 2 + inp.sim.officers.len() * 4;
    if out_buf.len() < needed {
        return 0;
    }
    out_buf[0..4].copy_from_slice(&inp.sim.rng.seed.to_le_bytes());
    let mut p = 4;
    for u in &inp.sim.units {
        out_buf[p] = u.x;
        out_buf[p + 1] = u.y;
        out_buf[p + 2] = u.status;
        out_buf[p + 3] = u.flags;
        out_buf[p + 4] = u.morale;
        out_buf[p + 5] = u.mp;
        p += 6;
    }
    let oc = inp.sim.officers.len() as u16;
    out_buf[p..p + 2].copy_from_slice(&oc.to_le_bytes());
    p += 2;
    for o in &inp.sim.officers {
        out_buf[p..p + 2].copy_from_slice(&o.hp.to_le_bytes());
        out_buf[p + 2] = o.level;
        out_buf[p + 3] = o.exp;
        p += 4;
    }
    p
}

/// Extracts exact 32-dim NNUE feature vector from an encoded PlannerInput (for Phase 3 offline trainer).
pub fn extract_nnue_features_from_bytes(inp_bytes: &[u8], out_buf: &mut [u8]) -> usize {
    if out_buf.len() < nnue::FEAT_DIM * 4 {
        return 0;
    }
    let Some(inp) = decode_planner_input(inp_bytes) else {
        return 0;
    };
    let ctx = build_battle_ctx(&inp);
    let node = RolloutState::from_root(inp.sim.clone(), &ctx);
    let feats = nnue::extract_features(&node, &inp, &ctx);
    for (i, &v) in feats.iter().enumerate() {
        out_buf[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
    }
    nnue::FEAT_DIM * 4
}

#[inline]
fn rollout_continuation_score(r: &PlayoutResult, mode_hint: u8) -> f32 {
    let mut sc = 0.0f32;
    if r.vip_dead {
        sc -= 100_000.0 - (r.vip_dead_turn as f32) * 300.0;
    }
    if r.won {
        sc += match mode_hint {
            1 => {
                if r.won_by_early_exit {
                    55_000.0 - (r.won_turn as f32) * 800.0
                } else {
                    20_000.0 - (r.won_turn as f32) * 400.0
                }
            }
            2 => -12_000.0, // Farm mode strictly penalizes ending the battle prematurely!
            3 => 42_000.0 - (r.won_turn as f32) * 800.0,
            4 => -6_000.0,  // ClearNoEarlyWin: clear threats & earn EXP without prematurely ending battle!
            _ => 42_000.0,
        };
    }
    sc -= (r.ally_deaths as f32) * 3_800.0;
    sc += r.vip_min_hp_ratio * 1_400.0;
    sc += r.ally_hp_ratio * 650.0;
    if mode_hint == 2 {
        sc += r.weighted_exp * 50.0;
    } else if mode_hint == 4 {
        sc += r.weighted_exp * 22.0;
        sc -= r.enemy_hp_ratio * 1_200.0;
    } else {
        sc += r.weighted_exp * 8.0;
        sc -= r.enemy_hp_ratio * 1_500.0;
    }
    if mode_hint == 1 && r.final_escape_dist < 0xffff {
        sc -= (r.final_escape_dist.min(200) as f32) * 45.0;
    }
    if r.duel_triggered && mode_hint != 2 && mode_hint != 4 {
        sc += 900.0;
    }
    sc
}

/// Evaluates a batch of Turn-0 candidate DirectAction lists over `min(horizon, rem_turns)` full turns (default 5 turns:
/// Turn 0 = candidate, Turns 1..horizon-1 = exact MAIN.EXE enemy AI + full-strength Rust policy)
/// in ONE zero-overhead WASM call (~3-8ms total for 6 candidates!).
///
/// Input `cand_bytes`:
///   `[horizon:u8, seed_count:u8, mode_hint:u8, cand_count:u8, (n_acts:u8, n_acts * 6B DirectAction)...]`
/// Output `out_buf` (`cand_count * 28` bytes, little-endian):
///   `+0: vip_dead_pct(u8), +1: won_pct(u8), +2: won_by_exit_pct(u8), +3: duel_pct(u8),`
///   `+4: vip_min_hp_pct(u8), +5: ally_hp_pct(u8), +6: final_escape_dist(u16),`
///   `+8: ally_deaths_avg(f32), +12: exp_gain_avg(f32), +16: kills_avg(f32), +20: enemy_hp_ratio_avg(f32), +24: won_turn_avg(f32)`
pub fn eval_candidates_rollout(inp_bytes: &[u8], cand_bytes: &[u8], out_buf: &mut [u8]) -> usize {
    if cand_bytes.len() < 4 {
        return 0;
    }
    let Some(inp) = decode_planner_input(inp_bytes) else {
        return 0;
    };
    let rem_turns = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;
    let horizon = (cand_bytes[0] as usize).clamp(1, 10).min(rem_turns);
    let seed_count = (cand_bytes[1] as usize).clamp(1, 5);
    let mode_hint = cand_bytes[2];
    let cand_count = cand_bytes[3] as usize;
    let needed = cand_count * 28;
    if cand_count == 0 || out_buf.len() < needed {
        return 0;
    }

    let ctx = build_battle_ctx(&inp);
    let root = RolloutState::from_root(inp.sim.clone(), &ctx);
    let init_enemies = (PLAYER_SLOTS..UNIT_SLOTS)
        .filter(|&s| inp.sim.units[s].status == status::FIELD)
        .count();

    let (mode_a, mode_b) = match mode_hint {
        1 => (PlayoutMode::EscapeFlank, PlayoutMode::FightThenEscape),
        2 => (PlayoutMode::SafeFarm, PlayoutMode::SafeFarm),
        3 if inp.directive.active && inp.directive.win_method == 2 => {
            (PlayoutMode::SpecialWinDirect, PlayoutMode::Combat)
        }
        3 => (PlayoutMode::BossRush, PlayoutMode::Combat),
        4 => (PlayoutMode::Combat, PlayoutMode::SafeFarm),
        _ => (PlayoutMode::Phalanx, PlayoutMode::Combat),
    };

    const BASE_SEEDS: [u32; 5] = [12345, 54321, 99991, 31337, 77777];
    let mut sc_buf = AiScratch::new(inp.st.width * inp.st.height);
    let mut ws = PlayoutWorkspace::new(inp.st.width * inp.st.height);
    let mut sims_run = 0u32;
    let mut acts_buf: Vec<DirectAction> = Vec::with_capacity(PLAYER_SLOTS);

    let mut pos = 4usize;
    let mut out_off = 0usize;
    for _ in 0..cand_count {
        if pos >= cand_bytes.len() {
            return 0;
        }
        let n_acts = cand_bytes[pos] as usize;
        pos += 1;
        if pos + n_acts * 6 > cand_bytes.len() {
            return 0;
        }
        acts_buf.clear();
        for i in 0..n_acts {
            let o = pos + i * 6;
            let kind = match cand_bytes[o + 3] {
                0 => DirectKind::Wait,
                1 => DirectKind::Attack,
                2 => DirectKind::Tactic,
                3 => DirectKind::Item,
                4 => DirectKind::Pass,
                _ => DirectKind::Auto,
            };
            acts_buf.push(DirectAction {
                slot: cand_bytes[o],
                dest_x: cand_bytes[o + 1],
                dest_y: cand_bytes[o + 2],
                kind,
                id: cand_bytes[o + 4],
                target: cand_bytes[o + 5],
            });
        }
        pos += n_acts * 6;

        let mut vip_dead_cnt = 0u32;
        let mut won_cnt = 0u32;
        let mut won_exit_cnt = 0u32;
        let mut duel_cnt = 0u32;
        let mut worst_vip_hp = 1.0f32;
        let mut ally_hp_sum = 0.0f32;
        let mut esc_dist_sum = 0u32;
        let mut esc_dist_cnt = 0u32;
        let mut ally_deaths_sum = 0.0f32;
        let mut exp_sum = 0.0f32;
        let mut kills_sum = 0.0f32;
        let mut foe_hp_sum = 0.0f32;
        let mut won_turn_sum = 0.0f32;

        for si in 0..seed_count {
            let seed = BASE_SEEDS[si].wrapping_add((inp.turn as u32).wrapping_mul(997));
            let r_a = run_full_battle_playout(
                &root,
                Some(&acts_buf),
                &inp,
                &ctx,
                mode_a,
                horizon,
                seed,
                &mut sc_buf,
                &mut ws,
                &mut sims_run,
            );
            let mut best_r = if r_a.won
                && r_a.won_turn <= 1
                && !r_a.vip_dead
                && r_a.ally_deaths == 0
                && (mode_hint != 1 || r_a.won_by_early_exit)
            {
                r_a
            } else {
                let r_b = run_full_battle_playout(
                    &root,
                    Some(&acts_buf),
                    &inp,
                    &ctx,
                    mode_b,
                    horizon,
                    seed,
                    &mut sc_buf,
                    &mut ws,
                    &mut sims_run,
                );
                if rollout_continuation_score(&r_b, mode_hint) > rollout_continuation_score(&r_a, mode_hint) {
                    r_b
                } else {
                    r_a
                }
            };
            if mode_hint == 0 && (best_r.vip_dead || best_r.ally_deaths >= 2) {
                let r_def = run_full_battle_playout(
                    &root,
                    Some(&acts_buf),
                    &inp,
                    &ctx,
                    PlayoutMode::Defense,
                    horizon,
                    seed,
                    &mut sc_buf,
                    &mut ws,
                    &mut sims_run,
                );
                if rollout_continuation_score(&r_def, mode_hint) > rollout_continuation_score(&best_r, mode_hint) {
                    best_r = r_def;
                }
            }
            if mode_hint != 1
                && mode_hint != 2
                && ctx.escape_reachable
                && !inp.escape_coords.is_empty()
                && (best_r.vip_dead || best_r.ally_deaths >= 2 || (mode_hint == 3 && !best_r.won))
            {
                let r_c = run_full_battle_playout(
                    &root,
                    Some(&acts_buf),
                    &inp,
                    &ctx,
                    PlayoutMode::EscapeFlank,
                    horizon,
                    seed,
                    &mut sc_buf,
                    &mut ws,
                    &mut sims_run,
                );
                let allow_esc_win = mode_hint == 3 || !inp.directive.forbid_early_end() || best_r.vip_dead || best_r.ally_deaths >= 2;
                if allow_esc_win && rollout_continuation_score(&r_c, mode_hint) > rollout_continuation_score(&best_r, mode_hint) {
                    best_r = r_c;
                }
            }

            if best_r.vip_dead {
                vip_dead_cnt += 1;
            }
            if best_r.won {
                won_cnt += 1;
                won_turn_sum += (best_r.won_turn as f32).max(1.0);
            } else {
                won_turn_sum += (horizon + 1) as f32;
            }
            if best_r.won_by_early_exit {
                won_exit_cnt += 1;
            }
            if best_r.duel_triggered {
                duel_cnt += 1;
            }
            if best_r.vip_min_hp_ratio < worst_vip_hp {
                worst_vip_hp = best_r.vip_min_hp_ratio;
            }
            ally_hp_sum += best_r.ally_hp_ratio;
            if best_r.final_escape_dist < 0xffff {
                esc_dist_sum += best_r.final_escape_dist as u32;
                esc_dist_cnt += 1;
            }
            ally_deaths_sum += best_r.ally_deaths as f32;
            exp_sum += best_r.weighted_exp;
            kills_sum += init_enemies.saturating_sub(best_r.enemies_left) as f32;
            foe_hp_sum += best_r.enemy_hp_ratio;
        }

        let denom = seed_count as f32;
        out_buf[out_off] = ((vip_dead_cnt * 100) / (seed_count as u32)).min(100) as u8;
        out_buf[out_off + 1] = ((won_cnt * 100) / (seed_count as u32)).min(100) as u8;
        out_buf[out_off + 2] = ((won_exit_cnt * 100) / (seed_count as u32)).min(100) as u8;
        out_buf[out_off + 3] = ((duel_cnt * 100) / (seed_count as u32)).min(100) as u8;
        out_buf[out_off + 4] = (worst_vip_hp.clamp(0.0, 1.0) * 100.0).round() as u8;
        out_buf[out_off + 5] = ((ally_hp_sum / denom).clamp(0.0, 1.0) * 100.0).round() as u8;
        let avg_esc: u16 = if esc_dist_cnt > 0 {
            (esc_dist_sum / esc_dist_cnt).min(0xfffe) as u16
        } else {
            0xffff
        };
        out_buf[out_off + 6..out_off + 8].copy_from_slice(&avg_esc.to_le_bytes());
        out_buf[out_off + 8..out_off + 12].copy_from_slice(&(ally_deaths_sum / denom).to_le_bytes());
        out_buf[out_off + 12..out_off + 16].copy_from_slice(&(exp_sum / denom).to_le_bytes());
        out_buf[out_off + 16..out_off + 20].copy_from_slice(&(kills_sum / denom).to_le_bytes());
        out_buf[out_off + 20..out_off + 24].copy_from_slice(&(foe_hp_sum / denom).to_le_bytes());
        out_buf[out_off + 24..out_off + 28].copy_from_slice(&(won_turn_sum / denom).to_le_bytes());
        out_off += 28;
    }

    out_off
}
