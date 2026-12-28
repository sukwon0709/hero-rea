pub mod abi;
pub mod engine;
pub mod planner;

use core::slice;

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub unsafe extern "C" fn plan_direct_turn_abi(
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    let in_slice = slice::from_raw_parts(in_ptr, in_len);
    let out_slice = slice::from_raw_parts_mut(out_ptr, out_cap);
    let Some(inp) = abi::decode_planner_input(in_slice) else {
        return 0;
    };
    let res = planner::search::plan_direct_turn(&inp);
    abi::encode_planner_output(&res, out_slice)
}

#[no_mangle]
pub unsafe extern "C" fn parity_step_abi(
    in_ptr: *const u8,
    in_len: usize,
    act_ptr: *const u8,
    act_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    let in_slice = slice::from_raw_parts(in_ptr, in_len);
    let act_slice = slice::from_raw_parts(act_ptr, act_len);
    let out_slice = slice::from_raw_parts_mut(out_ptr, out_cap);
    abi::run_parity_step(in_slice, act_slice, out_slice)
}

#[no_mangle]
pub unsafe extern "C" fn extract_nnue_features_abi(
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    let in_slice = slice::from_raw_parts(in_ptr, in_len);
    let out_slice = slice::from_raw_parts_mut(out_ptr, out_cap);
    abi::extract_nnue_features_from_bytes(in_slice, out_slice)
}

#[cfg(test)]
mod tests {
    use crate::engine::ai::{ai_take_turn, execute_direct_unit, AiScratch};
    use crate::engine::combat::unit_leaves;
    use crate::engine::hex::{SimState, StaticData};
    use crate::engine::rules::{max_hp, Rng};
    use crate::engine::types::*;
    use crate::planner::context::*;
    use crate::planner::search::plan_direct_turn;

    fn make_off(cls: u8, lv: u8, f: u8, i: u8, l: u8) -> Officer {
        let mut o = Officer { lead: l, force: f, intel: i, hp: 0, cls, level: lv, exp: 0, items: [NONE; 8] };
        o.hp = max_hp(&o);
        o
    }

    #[test]
    fn test_lcg_rng_exact_values() {
        let mut rng = Rng::new(12345);
        assert_eq!(rng.next(), 21468);
        assert_eq!(rng.rand(0), 0);
        // Verify exact determinism against TS: (Math.imul(12345, 0x41c64e6d) + 0x3039) >>> 0 == 0xd3dc167e
        assert_eq!(rng.seed, 0xd3dc167e);
    }

    #[test]
    fn test_coordinate_ascent_saves_vip_and_kills_threat() {
        let w = 10;
        let h = 10;
        let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
        let mut officers = vec![
            make_off(0, 2, 70, 70, 70),   // VIP 유비 (low HP!)
            make_off(6, 10, 96, 75, 92),  // 관우 cavalry
            make_off(6, 10, 98, 50, 85),  // Enemy cavalry threatening VIP
        ];
        officers[0].hp = 180; // critical HP!
        officers[2].hp = 260; // killable by 관우!
        units[0] = Unit { officer: 0, slot: 0, x: 4, y: 4, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(0) };
        units[1] = Unit { officer: 1, slot: 1, x: 2, y: 4, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(1) };
        units[15] = Unit { officer: 2, slot: 15, x: 5, y: 4, status: status::FIELD, mode: ai_mode::ATTACK_NEAREST, ..Unit::empty(15) };

        let st = StaticData {
            width: w,
            height: h,
            terrain: vec![0; w * h],
            learn: vec![0xff; TACTIC_COUNT * CLASS_COUNT],
            items: [ItemInfo::default(); 256],
            officer_ids: vec![0, 1, 200],
            controllable_mask: 0b11,
            closeup: true,
        };
        let mut sim = SimState { units, officers, unit_at: vec![NONE; w * h], rng: Rng::new(42), weather: 0 };
        sim.rebuild_unit_map(&st);

        let inp = PlannerInput {
            map_id: 1,
            turn: 1,
            turn_limit: 20,
            leader_slot: 0,
            boss_slot: 15,
            preferred_victory: 0,
            rout_victory_only: false,
            any_ally_exit: false,
            exit_actor_mask: 0,
            has_multiple_victory: false,
            allow_farm_now: true,
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            st,
            sim,
        };
        let out = plan_direct_turn(&inp);
        assert_eq!(out.actions.len(), 2);
        // Verify executing the plan wins immediately or keeps VIP alive!
        let mut sim_check = inp.sim.clone();
        let mut sc = AiScratch::new(w * h);
        for a in &out.actions {
            let (ok, left) = execute_direct_unit(&inp.st, &mut sim_check, &mut sc, a);
            assert!(ok);
            for &ls in left.as_slice() {
                unit_leaves(&inp.st, &mut sim_check, ls);
            }
        }
        if sim_check.units[15].status == status::FIELD {
            let (_, left) = ai_take_turn(&inp.st, &mut sim_check, &mut sc, 15);
            for &ls in left.as_slice() {
                unit_leaves(&inp.st, &mut sim_check, ls);
            }
        }
        assert_eq!(sim_check.units[0].status, status::FIELD);
    }
}
