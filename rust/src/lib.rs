pub mod abi;
pub mod engine;
pub mod planner;
#[cfg(kani)]
mod kani_proofs;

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
pub unsafe extern "C" fn plan_rl_turn_abi(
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
    let net = planner::rl_policy::RlPolicyNet::from_compiled_weights();
    let res = planner::rl_policy::plan_rl_turn(&net, &inp);
    abi::encode_planner_output(&res, out_slice)
}

#[no_mangle]
pub unsafe extern "C" fn plan_alphazero_turn_abi(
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
    let net = planner::rl_policy::RlPolicyNet::from_compiled_weights();
    let res = planner::rl_search::plan_alphazero_turn(&net, &inp, planner::rl_search::AzSearchConfig::fast());
    abi::encode_planner_output(&res, out_slice)
}

#[no_mangle]
pub unsafe extern "C" fn plan_mcts_turn_abi(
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
    let net = planner::rl_policy::RlPolicyNet::from_compiled_weights();
    let val_net = planner::rl_value::RlValueNet::from_compiled_weights();
    let res = planner::rl_mcts::plan_mcts_turn(&net, &val_net, &inp, planner::rl_mcts::MctsConfig::fast());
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

#[no_mangle]
pub unsafe extern "C" fn eval_candidates_rollout_abi(
    in_ptr: *const u8,
    in_len: usize,
    cand_ptr: *const u8,
    cand_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    let in_slice = slice::from_raw_parts(in_ptr, in_len);
    let cand_slice = slice::from_raw_parts(cand_ptr, cand_len);
    let out_slice = slice::from_raw_parts_mut(out_ptr, out_cap);
    abi::eval_candidates_rollout(in_slice, cand_slice, out_slice)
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
        let mut sim = SimState { units, officers, unit_at: vec![NONE; w * h], rng: Rng::new(42), weather: 0, terrain_overrides: Vec::new() };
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
            exit_bonus_exp: 0,
            combat_bonus_exp: 0,
            survive_victory_turn: 0,
            npc_exits: vec![],
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: LlmDirective::default(),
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

    #[test]
    fn test_forward_model_map_chip_and_ambush_parity() {
        use crate::planner::candidates::reachable_tiles;
        use crate::planner::sim::{step_full_turn, RolloutState};

        // 7x5 map split vertically at x=3 by an impassable wall (terrain 18 = wall/cliff, move_cost 100),
        // with a MAP_CHIP switch at (2,2) that turns (3,2) into plains (0), and an ambush zone at (4..6, 1..3).
        let w = 7usize;
        let h = 5usize;
        let mut terrain = vec![0u8; w * h];
        for y in 0..h {
            terrain[y * w + 3] = 18; // impassable wall
        }
        let st = StaticData {
            width: w,
            height: h,
            terrain,
            learn: vec![0xff; TACTIC_COUNT * CLASS_COUNT],
            items: [ItemInfo::default(); 256],
            officer_ids: vec![0, 200],
            controllable_mask: 0b1,
            closeup: false,
        };

        let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
        let officers = vec![
            make_off(0, 10, 80, 70, 80), // VIP ally
            make_off(0, 8, 60, 50, 60),  // Boss far away on hold
        ];
        units[0] = Unit { officer: 0, slot: 0, x: 1, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(0) };
        units[15] = Unit { officer: 1, slot: 15, x: 6, y: 4, status: status::FIELD, mode: ai_mode::HOLD, ..Unit::empty(15) };
        let mut sim = SimState {
            units,
            officers,
            unit_at: vec![NONE; w * h],
            rng: Rng::new(42),
            weather: 0,
            terrain_overrides: Vec::new(),
        };
        sim.rebuild_unit_map(&st);

        let inp = PlannerInput {
            map_id: 99,
            turn: 1,
            turn_limit: 20,
            leader_slot: 0,
            boss_slot: 15,
            preferred_victory: 0,
            rout_victory_only: false,
            any_ally_exit: false,
            exit_actor_mask: 0,
            has_multiple_victory: false,
            allow_farm_now: false,
            exit_bonus_exp: 0,
            combat_bonus_exp: 0,
            survive_victory_turn: 0,
            npc_exits: vec![],
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![TreasureInfo {
                x: 2,
                y: 2,
                who_officer: 0xffff,
                is_switch: true,
                is_victory_switch: false,
                map_chips: vec![(3, 2, 0)],
                spawn_count: 0,
                spawn_coords: vec![],
                spawn_slots: vec![],
            }],
            ambushes: vec![AmbushInfo {
                x1: 4,
                y1: 1,
                x2: 6,
                y2: 3,
                officer: 0xffff,
                spawn_count: 2,
                spawn_coords: vec![(5, 1), (5, 3)],
                spawn_slots: vec![],
                wakeups: vec![],
                effect_flags: 0,
            }],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: LlmDirective::default(),
            st,
            sim,
        };

        let ctx = build_battle_ctx(&inp);
        let root = RolloutState::from_root(inp.sim.clone(), &ctx);
        let mut sc = AiScratch::new(w * h);
        let mut grid = vec![NONE; w * h];

        // Before stepping on switch (2,2), (4,2) across the wall must be unreachable!
        reachable_tiles(&inp.st, &root.sim, 0, &mut grid);
        assert_eq!(grid[2 * w + 4], NONE, "wall should block (4,2) before MAP_CHIP switch");

        // Turn 1: Step on MAP_CHIP switch at (2,2).
        let t1 = step_full_turn(
            &root,
            &[DirectAction { slot: 0, dest_x: 2, dest_y: 2, kind: DirectKind::Wait, id: 0, target: NONE }],
            &inp,
            &ctx,
            &mut sc,
            100,
        );
        assert_eq!(t1.triggered_switch_mask, 1, "MAP_CHIP switch should trigger");
        assert_eq!(t1.sim.terrain_at(&inp.st, 3, 2), 0, "wall at (3,2) should open to plains");

        // Turn 2: Now (4,2) across the opened gate MUST be reachable!
        reachable_tiles(&inp.st, &t1.sim, 0, &mut grid);
        assert_ne!(grid[2 * w + 4], NONE, "(4,2) must be reachable through opened MAP_CHIP gate");
        assert_eq!(t1.triggered_ambush_mask, 0, "ambush should not fire before entering zone");

        // Turn 2: Walk through the opened gate into the ambush rectangle at (4,2).
        let t2 = step_full_turn(
            &t1,
            &[DirectAction { slot: 0, dest_x: 4, dest_y: 2, kind: DirectKind::Wait, id: 0, target: NONE }],
            &inp,
            &ctx,
            &mut sc,
            101,
        );
        assert_eq!(t2.triggered_ambush_mask, 1, "ambush must trigger upon entering zone");
        let enemy_cnt = (PLAYER_SLOTS..UNIT_SLOTS)
            .filter(|&s| t2.sim.units[s].status == status::FIELD)
            .count();
        assert_eq!(enemy_cnt, 3, "1 original boss + 2 spawned ambush enemies must be on field");
    }

    #[test]
    fn test_fast_playout_40turn_benchmark() {
        use crate::planner::candidates::generate_seed_plan_with_escape;
        use crate::planner::playout::{run_full_battle_playout, PlayoutMode, PlayoutWorkspace};
        use crate::planner::sim::{step_full_turn, RolloutState};
        use std::time::Instant;

        // Realistic 24x24 battle: 10 allies vs 18 enemies across mixed plains/forest/fortress/wall
        let w = 24usize;
        let h = 24usize;
        let mut terrain = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                if (x + y) % 7 == 0 {
                    terrain[y * w + x] = 2; // forest
                } else if x == 12 && y != 10 && y != 11 {
                    terrain[y * w + x] = 18; // wall with choke at (12,10)-(12,11)
                }
            }
        }
        terrain[10 * w + 18] = TERRAIN_FORTRESS;
        terrain[11 * w + 4] = TERRAIN_VILLAGE;

        let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
        let mut officers = Vec::new();
        let mut officer_ids = Vec::new();
        // 10 allies on left side
        for i in 0..10usize {
            let cls = match i {
                0 => 0,
                1 | 2 => 6,
                3 | 4 => 3,
                5 | 6 => 11,
                7 => CLASS_BAND,
                8 => CLASS_SUPPLY,
                _ => 0,
            };
            officers.push(make_off(cls, 18, 82, 75, 80));
            officer_ids.push(i as u16);
            units[i] = Unit {
                officer: i as u16,
                slot: i as u8,
                x: (2 + (i % 4) * 2) as u8,
                y: (6 + (i / 4) * 4) as u8,
                morale: 100,
                mp: 60,
                status: status::FIELD,
                mode: ai_mode::PLAYER,
                ..Unit::empty(i as u8)
            };
        }
        // 18 enemies on right side
        for j in 0..18usize {
            let slot = PLAYER_SLOTS + j;
            let cls = match j % 5 {
                0 => 0,
                1 => 6,
                2 => 3,
                3 => 11,
                _ => CLASS_SORCERER,
            };
            officers.push(make_off(cls, 19, 80, 72, 78));
            officer_ids.push((100 + j) as u16);
            units[slot] = Unit {
                officer: (10 + j) as u16,
                slot: slot as u8,
                x: (14 + (j % 5) * 2) as u8,
                y: (4 + (j / 5) * 4) as u8,
                morale: 100,
                mp: 50,
                status: status::FIELD,
                mode: if j == 0 { ai_mode::HOLD } else { ai_mode::ATTACK_NEAREST },
                ..Unit::empty(slot as u8)
            };
        }
        units[PLAYER_SLOTS].x = 18;
        units[PLAYER_SLOTS].y = 10;

        let mut learn = vec![0xffu8; TACTIC_COUNT * CLASS_COUNT];
        // Realistic MAIN.EXE tactic table: only Lord/Band/Supply/Sorcerer learn their class tactics
        for t in [0usize, 1, 21, 24] {
            learn[t * CLASS_COUNT + 0] = 1; // Lord/infantry
        }
        for t in [21usize, 24, 25, 30] {
            learn[t * CLASS_COUNT + CLASS_BAND as usize] = 1;
            learn[t * CLASS_COUNT + CLASS_SUPPLY as usize] = 1;
        }
        for t in [0usize, 1, 2, 5, 6, 10, 11, 15, 16] {
            learn[t * CLASS_COUNT + CLASS_SORCERER as usize] = 1;
        }
        let st = StaticData {
            width: w,
            height: h,
            terrain,
            learn,
            items: [ItemInfo::default(); 256],
            officer_ids,
            controllable_mask: (1u16 << 10) - 1,
            closeup: false,
        };
        let mut sim = SimState {
            units,
            officers,
            unit_at: vec![NONE; w * h],
            rng: Rng::new(12345),
            weather: 0,
            terrain_overrides: Vec::new(),
        };
        sim.rebuild_unit_map(&st);

        let inp = PlannerInput {
            map_id: 77,
            turn: 0,
            turn_limit: 40,
            leader_slot: 0,
            boss_slot: PLAYER_SLOTS as u8,
            preferred_victory: 0,
            rout_victory_only: false,
            any_ally_exit: false,
            exit_actor_mask: 0,
            has_multiple_victory: false,
            allow_farm_now: false,
            exit_bonus_exp: 0,
            combat_bonus_exp: 0,
            survive_victory_turn: 0,
            npc_exits: vec![],
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: LlmDirective::default(),
            st,
            sim,
        };

        let ctx = build_battle_ctx(&inp);
        let root = RolloutState::from_root(inp.sim.clone(), &ctx);
        let mut sc_buf = AiScratch::new(w * h);
        let mut ws = PlayoutWorkspace::new(w * h);

        // 1) Old full generate_seed_plan + step_full_turn (5 runs)
        let t0 = Instant::now();
        let mut old_turns = 0u32;
        for run in 0..5u32 {
            let mut st_r = root.clone();
            for step in 0..40usize {
                let plan = generate_seed_plan_with_escape(&inp, &st_r.sim, &ctx, PolicyStyle::Phalanx, &mut sc_buf, true);
                if plan.is_empty() {
                    break;
                }
                st_r = step_full_turn(&st_r, &plan, &inp, &ctx, &mut sc_buf, 1000 + run * 97 + step as u32 * 733);
                old_turns += 1;
                if st_r.won_turn > 0 || st_r.vip_dead_turn > 0 {
                    break;
                }
            }
        }
        let old_ms = t0.elapsed().as_secs_f64() * 1000.0;

        // 2) New fast full-battle playout (20 runs)
        let t1 = Instant::now();
        let mut new_turns = 0u32;
        let mut wins = 0u32;
        for run in 0..20u32 {
            let mut sr = 0u32;
            let res = run_full_battle_playout(
                &root,
                None,
                &inp,
                &ctx,
                PlayoutMode::Combat,
                40,
                1000 + run * 97,
                &mut sc_buf,
                &mut ws,
                &mut sr,
            );
            new_turns += sr;
            if res.won {
                wins += 1;
            }
        }
        let new_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let old_us_per_turn = (old_ms * 1000.0) / (old_turns.max(1) as f64);
        let new_us_per_turn = (new_ms * 1000.0) / (new_turns.max(1) as f64);
        let speedup = old_us_per_turn / new_us_per_turn.max(0.001);
        eprintln!(
            "[PLAYOUT BENCH 10v18 24x24] old={:.1}us/turn ({} turns, {:.2}ms/40t) | new={:.1}us/turn ({} turns, {:.2}ms/40t) | speedup={:.2}x | wins={}/20",
            old_us_per_turn,
            old_turns,
            old_us_per_turn * 40.0 / 1000.0,
            new_us_per_turn,
            new_turns,
            new_us_per_turn * 40.0 / 1000.0,
            speedup,
            wins
        );
        assert!(new_turns > 0);
    }

    #[test]
    fn test_forward_model_v3_wakeup_survive_and_npc_exit_parity() {
        use crate::planner::sim::{step_full_turn, RolloutState};

        let w = 10usize;
        let h = 5usize;
        let st = StaticData {
            width: w,
            height: h,
            terrain: vec![0u8; w * h],
            learn: vec![0xff; TACTIC_COUNT * CLASS_COUNT],
            items: [ItemInfo::default(); 256],
            officer_ids: vec![0, 344, 200],
            controllable_mask: 0b01, // slot 0 = controllable VIP, slot 1 = green NPC escort
            closeup: false,
        };

        let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
        let officers = vec![
            make_off(0, 15, 80, 75, 80),
            make_off(0, 15, 70, 70, 70),
            make_off(0, 15, 80, 75, 80),
        ];
        units[0] = Unit { officer: 0, slot: 0, x: 1, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(0) };
        units[1] = Unit {
            officer: 1,
            slot: 1,
            x: 5,
            y: 2,
            tx: 8,
            ty: 2,
            status: status::FIELD,
            mode: ai_mode::MOVE_NO_ATTACK,
            ..Unit::empty(1)
        };
        units[15] = Unit { officer: 2, slot: 15, x: 9, y: 4, status: status::FIELD, mode: ai_mode::HOLD, ..Unit::empty(15) };

        let mut sim = SimState {
            units,
            officers,
            unit_at: vec![NONE; w * h],
            rng: Rng::new(7),
            weather: 0,
            terrain_overrides: Vec::new(),
        };
        sim.rebuild_unit_map(&st);

        // 1) Pure SET_AI ambush wakeup (spawn_count = 0): flips slot 15 HOLD -> ATTACK_NEAREST with ZERO fake clones!
        let inp_wake = PlannerInput {
            map_id: 101,
            turn: 0,
            turn_limit: 20,
            leader_slot: 0,
            boss_slot: 15,
            preferred_victory: 0,
            rout_victory_only: false,
            any_ally_exit: false,
            exit_actor_mask: 0,
            has_multiple_victory: false,
            allow_farm_now: false,
            exit_bonus_exp: 0,
            combat_bonus_exp: 0,
            survive_victory_turn: 2, // surviving Turn 1 reaches Turn 2 -> auto-victory!
            npc_exits: vec![NpcExit { slot: 1, x1: 8, y1: 2, x2: 8, y2: 2 }],
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![AmbushInfo {
                x1: 2,
                y1: 1,
                x2: 4,
                y2: 3,
                officer: 0xffff,
                spawn_count: 0,
                spawn_coords: vec![],
                spawn_slots: vec![],
                wakeups: vec![WakeupAction {
                    slot: 15,
                    mode: ai_mode::ATTACK_NEAREST,
                    tx: NONE,
                    ty: NONE,
                    target_slot: NONE,
                }],
                effect_flags: 0,
            }],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: LlmDirective::default(),
            st: st.clone(),
            sim: sim.clone(),
        };

        let ctx = build_battle_ctx(&inp_wake);
        let root = RolloutState::from_root(inp_wake.sim.clone(), &ctx);
        let mut sc = AiScratch::new(w * h);
        let t1 = step_full_turn(
            &root,
            &[DirectAction { slot: 0, dest_x: 2, dest_y: 2, kind: DirectKind::Wait, id: 0, target: NONE }],
            &inp_wake,
            &ctx,
            &mut sc,
            99,
        );
        assert_eq!(t1.triggered_ambush_mask, 1);
        assert_eq!(t1.sim.units[15].mode, ai_mode::ATTACK_NEAREST, "SET_AI must wake existing slot 15");
        let enemy_cnt = (PLAYER_SLOTS..UNIT_SLOTS)
            .filter(|&s| t1.sim.units[s].status == status::FIELD)
            .count();
        assert_eq!(enemy_cnt, 1, "Pure SET_AI wakeup must spawn ZERO fake clone enemies");
        assert_eq!(t1.won_turn, 1, "NPC reaching (8,2) or surviving to turn 2 must register win");

        // 2) Verify survive_victory_turn alone (with npc_exits empty) wins cleanly at turn 2
        let mut inp_surv = inp_wake.clone();
        inp_surv.npc_exits.clear();
        let ctx_s = build_battle_ctx(&inp_surv);
        let t1_s = step_full_turn(
            &RolloutState::from_root(inp_surv.sim.clone(), &ctx_s),
            &[DirectAction { slot: 0, dest_x: 1, dest_y: 2, kind: DirectKind::Wait, id: 0, target: NONE }],
            &inp_surv,
            &ctx_s,
            &mut sc,
            99,
        );
        assert_eq!(t1_s.won_turn, 1, "survive_victory_turn=2 must win when Turn 1 completes with VIP alive");
    }

    #[test]
    fn test_llm_directive_steers_coordinate_ascent() {
        let w = 8usize;
        let h = 6usize;
        let st = StaticData {
            width: w,
            height: h,
            terrain: vec![0u8; w * h],
            learn: vec![0xff; TACTIC_COUNT * CLASS_COUNT],
            items: [ItemInfo::default(); 256],
            officer_ids: vec![0, 1, 200, 201],
            controllable_mask: 0b11,
            closeup: false,
        };
        let mut units = core::array::from_fn(|i| Unit::empty(i as u8));
        let mut o0 = make_off(0, 10, 85, 80, 80); // VIP
        let mut o1 = make_off(6, 12, 95, 95, 70); // Cav attacker
        let mut o15 = make_off(0, 8, 55, 50, 50); // Held boss (100 HP — 1-shottable!)
        let mut o16 = make_off(0, 8, 55, 50, 50); // Focus target (100 HP — 1-shottable!)
        o0.hp = 650;
        o1.hp = 850;
        o15.hp = 100;
        o16.hp = 100;
        let officers = vec![o0, o1, o15, o16];
        units[0] = Unit { officer: 0, slot: 0, x: 1, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(0) };
        units[1] = Unit { officer: 1, slot: 1, x: 3, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(1) };
        units[15] = Unit { officer: 2, slot: 15, x: 4, y: 2, status: status::FIELD, mode: ai_mode::HOLD, ..Unit::empty(15) };
        units[16] = Unit { officer: 3, slot: 16, x: 3, y: 3, status: status::FIELD, mode: ai_mode::HOLD, ..Unit::empty(16) };
        let mut sim = SimState {
            units,
            officers,
            unit_at: vec![NONE; w * h],
            rng: Rng::new(77),
            weather: 0,
            terrain_overrides: Vec::new(),
        };
        sim.rebuild_unit_map(&st);

        // Directive: FARM_CLOCK/HERD with keep_alive=[s15(boss)] + focus=[s16] + forbid_early_end!
        let mut dir = LlmDirective::default();
        dir.active = true;
        dir.phase = 1; // HERD_SANDBAG / keep boss alive
        dir.win_method = 3;
        dir.flags = 1 | 8; // forbid_early_end | save_consumables
        dir.closeout_turn = 18;
        dir.sandbag_slot = 15;
        dir.focus_mask = 1u32 << (16 - PLAYER_SLOTS);
        dir.keep_alive_mask = 1u32 << (15 - PLAYER_SLOTS);
        dir.kill_prio_rank[1] = 0;

        let inp = PlannerInput {
            map_id: 2,
            turn: 2,
            turn_limit: 20,
            leader_slot: 0,
            boss_slot: 15,
            preferred_victory: 0,
            rout_victory_only: false,
            any_ally_exit: false,
            exit_actor_mask: 0,
            has_multiple_victory: false,
            allow_farm_now: true,
            exit_bonus_exp: 0,
            combat_bonus_exp: 0,
            survive_victory_turn: 0,
            npc_exits: vec![],
            vip_officer_ids: vec![0],
            escape_coords: vec![],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: dir,
            st,
            sim,
        };
        let out = plan_direct_turn(&inp);
        assert_eq!(out.actions.len(), 2);
        // Must NOT prematurely kill protected keep_alive boss s15!
        let killed_boss = out.actions.iter().any(|a| a.kind == DirectKind::Attack && a.target == 15);
        assert!(!killed_boss, "Directive keep_alive + forbid_early_end must spare boss s15! got: {:?}", out.actions);
        // Should focus-fire focus_mask target s16!
        let hit_focus = out.actions.iter().any(|a| a.kind == DirectKind::Attack && a.target == 16);
        assert!(hit_focus, "Directive focus_mask should steer attacker onto s16! got: {:?}", out.actions);
    }

    #[test]
    fn directive_clear_threats_defers_premature_castle_exit_for_exp() {
        let w = 10usize;
        let h = 6usize;
        let terrain = vec![0u8; w * h];
        let st = StaticData {
            width: w,
            height: h,
            terrain,
            learn: vec![0xff; TACTIC_COUNT * CLASS_COUNT],
            items: [ItemInfo::default(); 256],
            officer_ids: vec![0, 1, 2, 200, 201, 202, 203],
            controllable_mask: 0b111, // s0 VIP, s1, s2
            closeup: false,
        };
        let mut units = std::array::from_fn(|s| Unit::empty(s as u8));
        let mut o0 = make_off(0, 12, 85, 80, 85); // VIP right next to exit (0,2)!
        let mut o1 = make_off(6, 14, 96, 80, 90);
        let mut o2 = make_off(6, 14, 94, 60, 88);
        let mut o15 = make_off(0, 10, 60, 50, 60);
        let mut o16 = make_off(0, 10, 60, 50, 60);
        let mut o17 = make_off(0, 10, 60, 50, 60);
        let mut o18 = make_off(0, 10, 60, 50, 60);
        o0.hp = 950;
        o1.hp = 1100;
        o2.hp = 1100;
        o15.hp = 260;
        o16.hp = 260;
        o17.hp = 260;
        o18.hp = 260;
        let officers = vec![o0, o1, o2, o15, o16, o17, o18];
        // VIP at (1,2) is 1 tile from exit (0,2); 4 weak foes sit at x=5..7!
        units[0] = Unit { officer: 0, slot: 0, x: 1, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(0) };
        units[1] = Unit { officer: 1, slot: 1, x: 4, y: 2, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(1) };
        units[2] = Unit { officer: 2, slot: 2, x: 4, y: 3, status: status::FIELD, mode: ai_mode::PLAYER, ..Unit::empty(2) };
        units[15] = Unit { officer: 3, slot: 15, x: 6, y: 2, status: status::FIELD, mode: ai_mode::HOLD, ..Unit::empty(15) };
        units[16] = Unit { officer: 4, slot: 16, x: 5, y: 2, status: status::FIELD, mode: ai_mode::ATTACK_NEAREST, ..Unit::empty(16) };
        units[17] = Unit { officer: 5, slot: 17, x: 5, y: 3, status: status::FIELD, mode: ai_mode::ATTACK_NEAREST, ..Unit::empty(17) };
        units[18] = Unit { officer: 6, slot: 18, x: 6, y: 3, status: status::FIELD, mode: ai_mode::ATTACK_NEAREST, ..Unit::empty(18) };
        let mut sim = SimState {
            units,
            officers,
            unit_at: vec![NONE; w * h],
            rng: Rng::new(77),
            weather: 0,
            terrain_overrides: Vec::new(),
        };
        sim.rebuild_unit_map(&st);

        let mut dir = LlmDirective::default();
        dir.active = true;
        dir.phase = 0; // CLEAR_THREATS
        dir.win_method = 1; // exit (after clearing!)
        dir.flags = 1 | 8; // forbid_early_end | save_consumables
        dir.closeout_turn = 22;
        dir.focus_mask = (1u32 << 0) | (1u32 << 1) | (1u32 << 2) | (1u32 << 3);

        let inp = PlannerInput {
            map_id: 13,
            turn: 0,
            turn_limit: 25,
            leader_slot: 0,
            boss_slot: 15,
            preferred_victory: 0,
            rout_victory_only: true,
            any_ally_exit: false,
            exit_actor_mask: 1,
            has_multiple_victory: true,
            allow_farm_now: true,
            exit_bonus_exp: 50,
            combat_bonus_exp: 0,
            survive_victory_turn: 0,
            npc_exits: vec![],
            vip_officer_ids: vec![0],
            escape_coords: vec![(0, 2)],
            duels: vec![],
            treasures: vec![],
            ambushes: vec![],
            turn_reinforcements: vec![],
            exp_weights: [1.0; PLAYER_SLOTS],
            directive: dir,
            st,
            sim,
        };
        let out = plan_direct_turn(&inp);
        let vip_exited_t1 = out.actions.iter().any(|a| a.slot == 0 && a.dest_x == 0 && a.dest_y == 2);
        assert!(
            !vip_exited_t1,
            "CLEAR_THREATS + forbid_early_end must NOT sprint VIP onto exit (0,2) on Turn 1 while 4 weak enemies can be safely cleared! got: {:?}",
            out.actions
        );
    }
}

#[cfg(test)]
mod proptests {
    use proptest::prelude::*;
    use crate::abi::decode_planner_input;
    use crate::engine::rules::{
        attack_power, combat_exp, defence_power, max_hp, max_mp, morale_loss, physical_damage,
        tactic_damage, Rng,
    };
    use crate::engine::types::{ItemInfo, Officer, CLASS_COUNT, NONE, UNIT_SLOTS};

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(512))]

        #[test]
        fn prop_lcg_rng_determinism_and_bounds(seed in any::<u32>(), n in 0i32..=65535i32) {
            let mut r1 = Rng::new(seed);
            let mut r2 = Rng::new(seed);
            let v1 = r1.rand(n);
            let v2 = r2.rand(n);
            prop_assert_eq!(v1, v2);
            prop_assert_eq!(r1.seed, r2.seed);
            let m = n & 0xffff;
            if m == 0 {
                prop_assert_eq!(v1, 0);
                prop_assert_eq!(r1.seed, seed);
            } else {
                prop_assert!(v1 >= 0 && v1 < m);
            }
        }

        #[test]
        fn prop_physical_damage_bounds_and_counter(
            a_cls in 0u8..(CLASS_COUNT as u8),
            d_cls in 0u8..(CLASS_COUNT as u8),
            a_lv in 1u8..=99u8,
            d_lv in 1u8..=99u8,
            force in 1u8..=100u8,
            lead in 1u8..=100u8,
            intel in 1u8..=100u8,
            morale in 0u8..=100u8,
            terrain in 0u8..20u8,
        ) {
            let items = [ItemInfo::default(); 256];
            let ao = Officer { lead, force, intel, hp: 500, cls: a_cls, level: a_lv, exp: 0, items: [NONE; 8] };
            let do_ = Officer { lead, force, intel, hp: 500, cls: d_cls, level: d_lv, exp: 0, items: [NONE; 8] };
            let hp = max_hp(&do_).max(1);
            let mp = max_mp(&ao);
            prop_assert!(mp <= 0x100);
            let atk = attack_power(&ao, morale, &items);
            let def = defence_power(&do_, morale, &items);
            prop_assert!(atk >= 1 && def >= 1);

            let direct = physical_damage(atk, def, a_cls, d_cls, terrain, hp, false);
            let counter = physical_damage(atk, def, a_cls, d_cls, terrain, hp, true);
            prop_assert!(direct >= 1 && direct <= hp);
            prop_assert!(counter >= 1 && counter <= direct);
        }

        #[test]
        fn prop_morale_loss_and_combat_exp(
            kind in 0u8..=3u8,
            hp in 1u16..=9999u16,
            dmg_frac in 0u16..=100u16,
            al in 1u8..=99u8,
            dl in 1u8..=99u8,
            morale in 0u8..=100u8,
            slot in 0u8..(UNIT_SLOTS as u8),
        ) {
            let dmg = ((hp as u32 * dmg_frac as u32) / 100) as u16;
            let loss = morale_loss(kind, dmg, hp, dl, morale);
            prop_assert!(loss <= morale);
            if dmg == hp {
                prop_assert_eq!(loss, morale);
            }
            let hit = combat_exp(true, al, dl, false, slot);
            let kill = combat_exp(true, al, dl, true, slot);
            prop_assert!(hit >= 4 && hit <= 16);
            prop_assert!(kill >= hit);
            if slot == 15 {
                prop_assert!(kill >= 52);
            }
            prop_assert_eq!(combat_exp(false, al, dl, true, slot), 0);
        }

        #[test]
        fn prop_tactic_damage_bounded(
            c_cls in 0u8..(CLASS_COUNT as u8),
            t_cls in 0u8..(CLASS_COUNT as u8),
            c_lv in 1u8..=99u8,
            t_lv in 1u8..=99u8,
            c_int in 0u8..=100u8,
            t_int in 0u8..=100u8,
            kind in 1u8..=3u8,
            element in 0u8..=2u8,
            power in 0u8..=3u8,
            terrain in 0u8..20u8,
            weather in 0u8..=5u8,
            hp in 0u16..=9999u16,
            seed in any::<u32>(),
        ) {
            let caster = Officer { lead: 50, force: 50, intel: c_int, hp: 500, cls: c_cls, level: c_lv, exp: 0, items: [NONE; 8] };
            let target = Officer { lead: 50, force: 50, intel: t_int, hp, cls: t_cls, level: t_lv, exp: 0, items: [NONE; 8] };
            let mut rng = Rng::new(seed);
            let dmg = tactic_damage(&mut rng, kind, element, power, &caster, &target, terrain, weather, hp);
            prop_assert!(dmg <= hp);
        }

        #[test]
        fn prop_abi_decode_never_panics_on_fuzz_bytes(bytes in prop::collection::vec(any::<u8>(), 0..128)) {
            let _ = decode_planner_input(&bytes);
        }

        #[test]
        fn prop_nnue_v2_forward_finite_and_bounded(
            raw in prop::collection::vec(-10.0f32..=10.0f32, 48..=48)
        ) {
            use crate::planner::nnue::{evaluate_features_multi, nnue_leaf_prior, nnue_playout_prior, FEAT_DIM, IS_TRAINED};
            let mut f = [0.0f32; FEAT_DIM];
            f.copy_from_slice(&raw);
            let nv = evaluate_features_multi(&f);
            prop_assert!(IS_TRAINED);
            prop_assert!(nv.win_prob.is_finite() && nv.win_prob >= 0.0 && nv.win_prob <= 1.0);
            prop_assert!(nv.surv_ratio.is_finite() && nv.surv_ratio >= 0.0 && nv.surv_ratio <= 1.0);
            prop_assert!(nv.exp_norm.is_finite() && nv.exp_norm >= 0.0 && nv.exp_norm <= 1.0);
            let lp = nnue_leaf_prior(nv);
            let pp = nnue_playout_prior(nv);
            prop_assert!(lp >= -7_401.0 && lp <= 7_401.0);
            prop_assert!(pp >= -113_001.0 && pp <= 113_001.0);
        }

        #[test]
        fn prop_rl_policy_forward_and_reward_invariants(
            raw in prop::collection::vec(-10.0f32..=10.0f32, 52..=52),
            exp_w in 0i32..=4000i32,
            exp_l in 0i32..=4000i32,
            deaths in 0u16..=14u16,
            vip_dead in any::<bool>(),
            exit_hi in any::<bool>(),
        ) {
            use crate::planner::rl_policy::{compute_episode_reward, RlEpisodeStats, RlPolicyNet};
            use crate::planner::rl_policy_weights::RL_FEAT_DIM;
            let mut f = [0.0f32; RL_FEAT_DIM];
            f.copy_from_slice(&raw);
            let net = RlPolicyNet::from_compiled_weights();
            let logit = net.forward(&f);
            prop_assert!(logit.is_finite() && logit >= -1e4 && logit <= 1e4);

            let win_st = RlEpisodeStats {
                won: true,
                raw_exp_gained: exp_w,
                ally_deaths: deaths,
                turns_played: 10,
                turn_limit: 30,
                ..Default::default()
            };
            let loss_st = RlEpisodeStats {
                won: false,
                vip_dead,
                raw_exp_gained: exp_l,
                ally_deaths: deaths,
                turns_played: 10,
                turn_limit: 30,
                enemy_hp_removed_frac: 1.0,
                exit_progress_frac: 1.0,
                ..Default::default()
            };
            prop_assert!(compute_episode_reward(&win_st, exit_hi) > compute_episode_reward(&loss_st, exit_hi));
        }

        #[test]
        fn prop_alphazero_horizon_3tier_invariants(
            exp_w in 0i32..=6000i32,
            exp_a in 0i32..=6000i32,
            exp_v in 0i32..=6000i32,
            d_w in 0u16..=14u16,
            d_a in 0u16..=14u16,
            d_v in 0u16..=14u16,
            exit_hi in any::<bool>(),
        ) {
            use crate::planner::rl_search::compute_horizon_eval;
            let r_win = compute_horizon_eval(true, false, false, false, exit_hi, exp_w, d_w, 0.0, 0.0, 0.0, 0.0);
            let r_alive = compute_horizon_eval(false, false, false, false, exit_hi, exp_a, d_a, 1.0, 1.0, 1.0, 1.0);
            let r_alive_min = compute_horizon_eval(false, false, false, false, exit_hi, 0, d_a, 0.0, 0.0, 0.0, 0.0);
            let r_vip_dead = compute_horizon_eval(false, false, true, false, exit_hi, exp_v, d_v, 1.0, 1.0, 1.0, 0.0);
            prop_assert!(r_win.is_finite() && r_alive.is_finite() && r_vip_dead.is_finite());
            prop_assert!(r_win > r_alive);
            prop_assert!(r_alive_min > r_vip_dead);
        }

        #[test]
        fn prop_value_net_bounded_and_mcts_dominance(
            raw in prop::collection::vec(-10.0f32..=10.0f32, 32..=32),
            p_alive in -770.0f64..=1400.0f64,
            alpha in 0.0f64..=0.5f64,
        ) {
            use crate::planner::rl_value::{blend_alive_value_eval, RlValueNet};
            use crate::planner::rl_value_weights::{TRAINED, VAL_FEAT_DIM};
            let mut f = [0.0f32; VAL_FEAT_DIM];
            f.copy_from_slice(&raw);
            let vn = RlValueNet::from_compiled_weights();
            prop_assert!(TRAINED && vn.trained);
            let v = vn.forward(&f);
            prop_assert!(v.is_finite() && v >= -1.0 && v <= 1.0);
            let blended = blend_alive_value_eval(p_alive, v, alpha);
            prop_assert!(blended.is_finite() && blended >= -770.0 && blended <= 1400.0);
            // Strictly inside ALIVE tier -> WIN (>=1510) > blended > VIP_DEAD (<=-900)
            prop_assert!(1510.0 > blended && blended > -900.0);
        }
    }
}



