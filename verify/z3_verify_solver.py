#!/usr/bin/env python3
"""
Z3 SMT Formal Verification Suite for hero-rea Tactical Solver & 1599 Lv.99 Economy.

Mathematically proves (UNSAT = 0 counterexamples across ALL real/integer inputs) or
discovers exact counterexamples (SAT) for:
  1. Option A Anti-Myopia Dominance in `passingEntries` (50-turn proven Rust vs 0-kill passive stall)
  2. Option A Surrounded Exit-Escape Dominance in `bestSurvivalFallback`
  3. No-Exit CLOSEOUT (boss) Corner-Retreat Non-Hijack in `bestSurvivalFallback`
  4. Turn-0 0-Death VIP-Drop vs Turn-0 Ally-Death Preference in `bestSurvivalFallback`
  5. 1599 Dual/Triple-Band MP Regeneration & Conservation Law (exact integer arithmetic)
  6. Classic DOS Battle Arithmetic Bounds (HP/MP/Morale non-negative & overflow-free)
"""

import sys
from z3 import And, Bool, If, Int, Not, Or, Real, Solver, sat, unsat


def prove(name: str, solver: Solver, strict: bool = True) -> bool:
    res = solver.check()
    if res == unsat:
        print(f"[PROVED UNSAT] {name}")
        return True
    if res == sat:
        model = solver.model()
        tag = "[COUNTEREXAMPLE SAT]" if strict else "[BOUNDARY FOUND]"
        print(f"{tag} {name}")
        print(f"  Model: {model}")
        return False
    print(f"[UNKNOWN] {name}")
    return False


def theorem_1_passing_entries_anti_myopia() -> bool:
    """
    Mirrors web/src/llm/tactical-solver.ts passingEntries Option A Anti-Myopia Guard.
    Verify whether a 0-kill, 0-win passive heuristic (EVADE-HEAL/SAFE-DEFENSE/PHALANX-HOLD)
    can beat a 50-turn proven-winning (winPct >= 50), VIP-safe (vipDead=0, vipMinHp>=45)
    RUST-RAW / RUST-DIR-SEARCH plan across realistic 5-turn rear-guard death deltas (<= 2.0).
    """
    s = Solver()
    rust_wp = Real("rust_winPct")
    rust_dead = Real("rust_allyDeathsAvg")
    pass_dead = Real("passive_allyDeathsAvg")
    rust_vip = Real("rust_vipMinHpPct")
    pass_vip = Real("passive_vipMinHpPct")
    rust_kills = Real("rust_killsAvg")
    rust_exp = Real("rust_expGainAvg")
    pass_exp = Real("passive_expGainAvg")

    # Domain: Rust is VIP-safe (vipMin >= 45), proven 50-turn win (>=50%), 0..2.0 rear-guard deaths
    # Passive kills 0 (killsAvg = 0), wins 0%, 0..2.0 deaths, VIP HP 45..100
    s.add(rust_wp >= 50, rust_wp <= 100)
    s.add(rust_dead >= 0, rust_dead <= 2.0)
    s.add(pass_dead >= 0, pass_dead <= rust_dead)
    s.add(rust_vip >= 45, rust_vip <= 100)
    s.add(pass_vip >= 45, pass_vip <= 100)
    s.add(rust_kills >= 0, rust_kills <= 5.0)
    s.add(rust_exp >= 0, rust_exp <= 100)
    s.add(pass_exp >= 0, pass_exp <= 40)

    # Exact score components from tactical-solver.ts L9302-9445 (normal combat, non-surrounded):
    # Rust: baseAnchor(380) + (rust_wp/100)*600 - rust_dead*1700 + rust_vip*8 + rust_kills*130 + rust_exp*3.5
    # Passive (0-kill, 0-win, rustProvenVsZeroKillStall=true): -3600 - pass_dead*1700 + pass_vip*8 + pass_exp*3.5
    rust_score = 380 + (rust_wp / 100) * 600 - rust_dead * 1700 + rust_vip * 8 + rust_kills * 130 + rust_exp * 3.5
    pass_score = -3600 - pass_dead * 1700 + pass_vip * 8 + pass_exp * 3.5

    # Query: can passive >= rust?
    s.add(pass_score >= rust_score)
    return prove(
        "Theorem 1: passingEntries Option A Anti-Myopia (50T proven Rust winPct>=50 vs 0-kill passive, dead<=2.0)",
        s,
        strict=True,
    )


def theorem_2_surrounded_exit_escape_fallback() -> bool:
    """
    Mirrors web/src/llm/tactical-solver.ts bestSurvivalFallback on surrounded exit-escape closeouts
    (isSurroundedExitEscapeFb = true).
    Verify whether a 0-win passive heuristic (EVADE-HEAL / SAFE-DEFENSE / CLOSEOUT-MARCH)
    with equal or worse escape distance can EVER outscore a VIP-safe 50-turn proven-winning
    RUST-DIR-SEARCH / RUST-RAW plan (up to 1 Turn-0 rear-guard death difference and 3.0 5T deaths).
    """
    s = Solver()
    rust_wp = Real("rust_winPct")
    rust_t0_dead = Int("rust_t0_dead")
    pass_t0_dead = Int("pass_t0_dead")
    rust_r5_dead = Real("rust_r5_dead")
    pass_r5_dead = Real("pass_r5_dead")
    rust_vip_t0 = Real("rust_vip_t0_hp")
    pass_vip_t0 = Real("pass_vip_t0_hp")
    rust_vip_r5 = Real("rust_vip_r5_hp")
    pass_vip_r5 = Real("pass_vip_r5_hp")
    rust_esc_d = Real("rust_esc_dist")
    pass_esc_d = Real("pass_esc_dist")

    s.add(rust_wp >= 50, rust_wp <= 100)
    s.add(rust_t0_dead >= 0, rust_t0_dead <= 2)
    s.add(pass_t0_dead >= 0, pass_t0_dead <= 2)
    s.add(rust_t0_dead - pass_t0_dead <= 1)  # at most 1 Turn-0 rear-guard screen loss diff
    s.add(rust_r5_dead >= 0, rust_r5_dead <= 3.0)
    s.add(pass_r5_dead >= 0, pass_r5_dead <= 3.0)
    s.add(rust_r5_dead - pass_r5_dead <= 2.0)
    s.add(rust_vip_t0 >= 45, rust_vip_t0 <= 100)
    s.add(pass_vip_t0 >= 45, pass_vip_t0 <= 100)
    s.add(rust_vip_r5 >= 45, rust_vip_r5 <= 100)
    s.add(pass_vip_r5 >= 45, pass_vip_r5 <= 100)
    s.add(rust_esc_d >= 0, rust_esc_d <= 40)
    s.add(pass_esc_d >= rust_esc_d, pass_esc_d <= 40)  # passive does not escape closer than Rust

    # Exact score components from tactical-solver.ts bestSurvivalFallback (isSurroundedExitEscapeFb=true):
    # t0AllyDeathW = 600, r5AllyDeathW = 500, escDistW = 220, rustAnchor = 380 + (wp/100)*1600, passivePen = -2400
    rust_fsc = (
        -rust_t0_dead * 600
        + rust_vip_t0 * 12
        + 380
        + (rust_wp / 100) * 1600
        - rust_r5_dead * 500
        + rust_vip_r5 * 10
        - rust_esc_d * 220
    )
    pass_fsc = (
        -pass_t0_dead * 600
        + pass_vip_t0 * 12
        - 2400
        - pass_r5_dead * 500
        + pass_vip_r5 * 10
        - pass_esc_d * 220
    )

    s.add(pass_fsc >= rust_fsc)
    return prove(
        "Theorem 2: bestSurvivalFallback Surrounded Exit-Escape Dominance (50T Rust vs non-progressing passive)",
        s,
        strict=True,
    )


def theorem_3_no_exit_boss_closeout_fallback() -> bool:
    """
    Mirrors web/src/llm/tactical-solver.ts bestSurvivalFallback on exits=0 CLOSEOUT (boss)
    with bossNearNow = true (e.g. #36 정군산 T11).
    Verify whether 0-win SAFE-DEFENSE / EVADE-HEAL (0 boss hits) can outscore a VIP-safe
    RUST-RAW / RUST-DIR-SEARCH plan with equal Turn-0 ally deaths and <= 1.0 5T death diff.
    """
    s = Solver()
    rust_wp = Real("rust_winPct")
    rust_r5_dead = Real("rust_r5_dead")
    pass_r5_dead = Real("pass_r5_dead")
    rust_vip_t0 = Real("rust_vip_t0")
    pass_vip_t0 = Real("pass_vip_t0")
    rust_vip_r5 = Real("rust_vip_r5")
    pass_vip_r5 = Real("pass_vip_r5")
    rust_boss_hits = Int("rust_boss_hits")

    s.add(rust_wp >= 0, rust_wp <= 100)
    s.add(rust_r5_dead >= 0, rust_r5_dead <= 4.0)
    s.add(pass_r5_dead >= 0, pass_r5_dead <= 4.0)
    s.add(rust_r5_dead - pass_r5_dead <= 1.0)
    s.add(rust_vip_t0 >= 45, rust_vip_t0 <= 100)
    s.add(pass_vip_t0 >= 45, pass_vip_t0 <= 100)
    s.add(rust_vip_r5 >= 45, rust_vip_r5 <= 100)
    s.add(pass_vip_r5 >= 45, pass_vip_r5 <= 100)
    s.add(rust_boss_hits >= 0, rust_boss_hits <= 5)

    # Exact score components from tactical-solver.ts L10128-10185:
    # bossNearNow passive penalty: -2400; Option A fbPassiveBlockedByRust penalty: -2400 -> total -4800!
    # Rust: +380 + (wp/100)*600 + bossHits*650 - rust_r5_dead*2000 + rust_vip_t0*12 + rust_vip_r5*10
    rust_fsc = 380 + (rust_wp / 100) * 600 + rust_boss_hits * 650 - rust_r5_dead * 2000 + rust_vip_t0 * 12 + rust_vip_r5 * 10
    pass_fsc = -2400 - 2400 - pass_r5_dead * 2000 + pass_vip_t0 * 12 + pass_vip_r5 * 10

    s.add(pass_fsc >= rust_fsc)
    return prove(
        "Theorem 3: bestSurvivalFallback exits=0 CLOSEOUT(boss) blocks 0-win SAFE-DEFENSE/EVADE-HEAL hijack",
        s,
        strict=True,
    )


def theorem_4_zero_death_vip_drop_preference() -> bool:
    """
    Mirrors web/src/llm/tactical-solver.ts bestSurvivalFallback (non-surrounded) + TLA+ Inv_FallbackAlignmentAndZeroDeathPref.
    Prove that at equal 5-turn survival, a Turn-0 0-death VIP-alive plan (vipWorstHpPct in [15, 100])
    ALWAYS strictly beats a Turn-0 >=1-ally-death plan (vipWorstHpPct in [15, 100])!
    """
    s = Solver()
    vip0 = Real("zero_dead_vip_hp")
    vip1 = Real("one_dead_vip_hp")
    dead1 = Int("ally_deaths")

    s.add(vip0 >= 15, vip0 <= 100)
    s.add(vip1 >= 15, vip1 <= 100)
    s.add(dead1 >= 1, dead1 <= 10)

    def fsc(d, vip):
        pen = If(vip < 35, (35 - vip) * 45, 0)
        return -d * 2400 + vip * 12 - pen

    s.add(fsc(dead1, vip1) >= fsc(0, vip0))
    return prove(
        "Theorem 4: bestSurvivalFallback Turn-0 0-death (vip>=15%) strictly beats Turn-0 ally-death",
        s,
        strict=True,
    )


def theorem_5_band_mp_conservation_law() -> bool:
    """
    Proves exact integer MP regeneration & infinite-cast theorems for 1599 Band/Supply batteries:
      mpGain(lv) = (lv // 10) + 1  (exact MAIN.EXE formula)
      (A) Single Band Lv >= 30 adjacent to any caster -> mpGain >= 4 -> infinite 4-MP #21 (+12 EXP/turn)
      (B) Single Band Lv >= 50 adjacent to Supply -> mpGain >= 6 -> infinite 6-MP #24 (+12 EXP/turn)
      (C) Dual Bands Lv1, Lv2 >= 70 adjacent to caster -> mpGain1 + mpGain2 >= 16 -> infinite 16-MP #30 (+8 EXP/turn)
      (D) Triple Bands Lv1, Lv2, Lv3 >= 70 adjacent to Supply -> sum(mpGain) >= 24 -> infinite 24-MP #33 (+8 EXP/turn)
    """
    all_ok = True

    def mp_gain(lv):
        return lv / 10 + 1  # Z3 integer division for lv >= 0 matches floor(lv / 10) + 1

    # (A) Single Band Lv >= 30 sustains 4-MP #21 forever
    s1 = Solver()
    lv1 = Int("lv1")
    s1.add(lv1 >= 30, lv1 <= 99)
    s1.add(mp_gain(lv1) < 4)
    all_ok &= prove("Theorem 5A: 1 Band (Lv>=30) sustains infinite 4-MP #21 (+12 EXP/turn)", s1)

    # (B) Single Band Lv >= 50 sustains 6-MP #24 forever
    s2 = Solver()
    lv2 = Int("lv2")
    s2.add(lv2 >= 50, lv2 <= 99)
    s2.add(mp_gain(lv2) < 6)
    all_ok &= prove("Theorem 5B: 1 Band (Lv>=50) sustains infinite 6-MP #24 (+12 EXP/turn)", s2)

    # (C) Dual Bands Lv >= 70 sustain infinite 16-MP #30 (+8 EXP/turn)
    s3 = Solver()
    a, b = Int("lv_band1"), Int("lv_band2")
    s3.add(a >= 70, a <= 99, b >= 70, b <= 99)
    s3.add(mp_gain(a) + mp_gain(b) < 16)
    all_ok &= prove("Theorem 5C: 2 Bands (Lv>=70) sustain infinite 16-MP #30 (+8 EXP/turn)", s3)

    # (D) Triple Bands Lv >= 70 sustain infinite 24-MP #33 (+8 EXP/turn)
    s4 = Solver()
    x, y, z = Int("lv_b1"), Int("lv_b2"), Int("lv_b3")
    s4.add(x >= 70, x <= 99, y >= 70, y <= 99, z >= 70, z <= 99)
    s4.add(mp_gain(x) + mp_gain(y) + mp_gain(z) < 24)
    all_ok &= prove("Theorem 5D: 3 Bands (Lv>=70) sustain infinite 24-MP #33 (+8 EXP/turn)", s4)

    return all_ok


def theorem_6_dos_morale_and_hp_invariants() -> bool:
    """
    Proves Classic DOS morale-drop & protected-sandbag safety invariants (mirrors hasProtectedMoraleRoutRisk):
      - When protected target has morale >= 30 and is NOT confused, a single #18 (-20) or #19 (-30)
        can only drop morale to 0 if initial morale <= drop. Our guard requires `morale - totalDrop >= 30`
        (unless target is already a clean morale=0 Zombie!).
      - Prove that under `hasProtectedMoraleRoutRisk == false`, a non-Zombie protected unit's post-drop
        morale is ALWAYS >= 30 (can NEVER drop to 0 and rout/confuse!).
    """
    s = Solver()
    morale = Int("morale")
    drop = Int("total_drop")
    is_zombie = Int("is_zombie")  # 1 if morale==0 && !confused

    s.add(morale >= 0, morale <= 100)
    s.add(drop >= 0, drop <= 90)
    s.add(Or(is_zombie == 0, is_zombie == 1))
    s.add((is_zombie == 1) == (morale == 0))

    # Guard passes when: is_zombie == 1 OR (morale - drop >= 30)
    guard_allows = Or(is_zombie == 1, morale - drop >= 30)
    post_morale = If(morale > drop, morale - drop, 0)

    # Check violation: guard allows a non-zombie to drop below 30!
    s.add(guard_allows, is_zombie == 0, post_morale < 30)
    return prove(
        "Theorem 6: Protected non-Zombie sandbag morale NEVER drops below 30 under hasProtectedMoraleRoutRisk",
        s,
        strict=True,
    )


def theorem_7_fallback_option_a_anti_myopia() -> bool:
    """
    Mirrors web/src/llm/tactical-solver.ts bestSurvivalFallback Option A Anti-Myopia Guard
    (`anchorWp >= 50 && r5.killsAvg < 0.5`).
    Proves that at equal Turn-0 ally deaths and <= 1.0 5-turn death delta, a 0-kill, 0-win
    passive fallback (PHALANX-HOLD / EVADE-HEAL / SAFE-DEFENSE) CANNOT outscore a VIP-safe
    50-turn proven-winning Rust plan (anchorWp >= 50).
    """
    s = Solver()
    rust_wp = Real("rust_winPct")
    rust_r5_dead = Real("rust_r5_dead")
    pass_r5_dead = Real("pass_r5_dead")
    rust_vip_t0 = Real("rust_vip_t0")
    pass_vip_t0 = Real("pass_vip_t0")
    rust_vip_r5 = Real("rust_vip_r5")
    pass_vip_r5 = Real("pass_vip_r5")
    rust_kills = Real("rust_kills")

    s.add(rust_wp >= 50, rust_wp <= 100)
    s.add(rust_r5_dead >= 0, rust_r5_dead <= 3.0)
    s.add(pass_r5_dead >= 0, pass_r5_dead <= rust_r5_dead)
    s.add(rust_r5_dead - pass_r5_dead <= 1.0)
    s.add(rust_vip_t0 >= 45, rust_vip_t0 <= 100)
    s.add(pass_vip_t0 >= 45, pass_vip_t0 <= 100)
    s.add(rust_vip_r5 >= 45, rust_vip_r5 <= 100)
    s.add(pass_vip_r5 >= 45, pass_vip_r5 <= 100)
    s.add(rust_kills >= 0, rust_kills <= 5.0)

    # Exact score components from tactical-solver.ts L10154-10196 (equal Turn-0 deaths, -3600 Option A guard):
    rust_fsc = 380 + (rust_wp / 100) * 600 - rust_r5_dead * 2000 + rust_vip_t0 * 12 + rust_vip_r5 * 10 + rust_kills * 120
    pass_fsc = -3600 - pass_r5_dead * 2000 + pass_vip_t0 * 12 + pass_vip_r5 * 10

    s.add(pass_fsc >= rust_fsc)
    return prove(
        "Theorem 7: bestSurvivalFallback Option A Anti-Myopia (50T Rust winPct>=50 vs 0-kill PHALANX-HOLD/EVADE)",
        s,
        strict=True,
    )


def theorem_8_prefix_regression_sanity_sat() -> bool:
    """
    Sanity / Non-Vacuity Meta-Proof (expects SAT):
    Removes the Option A `-3600` penalty from Theorem 1 and confirms Z3 immediately synthesizes
    a concrete counterexample where a 0-kill passive stall hijacks a 100%-win 50-turn Rust plan!
    """
    s = Solver()
    rust_wp = Real("rust_winPct")
    rust_dead = Real("rust_allyDeathsAvg")
    pass_dead = Real("passive_allyDeathsAvg")
    rust_vip = Real("rust_vipMinHpPct")
    pass_vip = Real("passive_vipMinHpPct")

    s.add(rust_wp == 100, rust_dead == 1.0, pass_dead == 0.0)
    s.add(rust_vip >= 45, rust_vip <= 100, pass_vip >= 45, pass_vip <= 100)

    rust_score = 380 + (rust_wp / 100) * 600 - rust_dead * 1700 + rust_vip * 8
    pass_score_unprotected = -pass_dead * 1700 + pass_vip * 8  # missing -3600 Option A guard!
    s.add(pass_score_unprotected >= rust_score)

    res = s.check()
    if res == sat:
        print(f"[SANITY SAT CONFIRMED] Theorem 8: Without Option A guard, Z3 synthesizes hijack counterexample: {s.model()}")
        return True
    print("[UNEXPECTED UNSAT] Theorem 8 sanity check failed!")
    return False


def theorem_9_rust_1599_objective_dominance() -> bool:
    """
    Theorem 9 (Rust Unified SafeFarm 1599 Objective, Conservation of MP, & Clean Zombie Safety):
    Verifies the exact `rust/src/planner/{sim,farm}.rs` + `rules.rs` invariants:
      (a) In `sim.rs` `safe_farm_mode` (`480 * funnel_exp + 160 * weighted_exp`), an unmaxed unit
          earning +8..+12 EXP strictly beats `Wait` (`0`) whenever `w_exp >= 0.5`.
      (b) In `farm.rs` `SafeFarm` Option B, Band/Supply cheap single-target heals (`4-MP #21` / `6-MP #24`,
          `base=13400 - mp*35`, +12 EXP) strictly dominate expensive unconditional AoE (`16-MP #30` / `24-MP #33`,
          `base=12400 - mp*20`, +8 EXP) on the same tile (`6x` EXP/MP efficiency!).
      (c) Casting `#18..#20` on a Clean Zombie (`old_morale == 0 && !confused`) satisfies
          `drop == 0 => new_morale == 0 => !(old_morale > new_morale) => !must_leave` (0% rout risk).
    """
    s = Solver()
    # Part (a): SafeFarm Cast vs Wait (negate: wait >= cast)
    w_exp = Real("w_exp")
    f_exp = Real("f_exp")
    exp_gain = Real("exp_gain")
    s_a = Solver()
    s_a.add(w_exp >= 0.5, w_exp <= 2.0)
    s_a.add(f_exp >= 0.0, f_exp <= w_exp)
    s_a.add(exp_gain >= 8.0, exp_gain <= 12.0)
    cast_delta = (exp_gain * f_exp) * 480.0 + (exp_gain * w_exp) * 160.0
    s_a.add(0.0 >= cast_delta)
    ok_a = prove("Theorem 9a: Rust SafeFarm Cast (+8..+12 EXP) strictly beats Wait", s_a, strict=True)

    # Part (b): Band/Supply 4-6 MP #21/#24 (+12 EXP) strictly dominates 16-24 MP #30/#33 (+8 EXP) in farm.rs Option B
    mp_single = Int("mp_single")
    mp_aoe = Int("mp_aoe")
    band_bonus = Real("band_bonus")
    rec_bonus = Real("rec_bonus")
    inc_dmg = Real("inc_dmg")
    s_b = Solver()
    s_b.add(Or(mp_single == 4, mp_single == 6))
    s_b.add(Or(mp_aoe == 16, mp_aoe == 24))
    s_b.add(band_bonus >= 0.0, band_bonus <= 1280.0)
    s_b.add(rec_bonus >= 0.0, rec_bonus <= 450.0)
    s_b.add(inc_dmg >= 0.0, inc_dmg <= 500.0)
    sc_single = 13400.0 + band_bonus + rec_bonus - mp_single * 35.0 - inc_dmg * 3.0
    sc_aoe = 12400.0 + band_bonus + rec_bonus - mp_aoe * 20.0 - inc_dmg * 3.0
    s_b.add(sc_aoe >= sc_single)
    ok_b = prove("Theorem 9b: Rust SafeFarm Band/Supply 4-6 MP #21/#24 (+12 EXP) strictly dominates 16-24 MP #30/#33", s_b, strict=True)

    # Part (c): Clean Zombie #18 safety (`old_morale == 0 && !confused => !(old > new) && !must_leave`)
    old_m = Int("old_m")
    raw_drop = Int("raw_drop")
    hp = Int("hp")
    was_confused = Bool("was_confused")
    s.add(old_m == 0, hp >= 1, was_confused == False, raw_drop >= 0, raw_drop <= 100)
    eff_drop = If(raw_drop < old_m, raw_drop, old_m)
    new_m = old_m - eff_drop
    # set_morale only sets CONFUSED when old_m > new_m
    becomes_confused = If(old_m > new_m, True, was_confused)
    routs = Or(hp == 0, And(becomes_confused, new_m == 0))
    s.add(routs == True)
    ok_c = prove("Theorem 9c: Clean Zombie (morale=0, !CONFUSED) has 0% rout risk under #18..#20", s, strict=True)
    return ok_a and ok_b and ok_c


def main() -> int:
    print("=== Z3 SMT Formal Verification Suite (hero-rea) ===")
    results = [
        theorem_1_passing_entries_anti_myopia(),
        theorem_2_surrounded_exit_escape_fallback(),
        theorem_3_no_exit_boss_closeout_fallback(),
        theorem_4_zero_death_vip_drop_preference(),
        theorem_5_band_mp_conservation_law(),
        theorem_6_dos_morale_and_hp_invariants(),
        theorem_7_fallback_option_a_anti_myopia(),
        theorem_8_prefix_regression_sanity_sat(),
        theorem_9_rust_1599_objective_dominance(),
    ]
    passed = sum(1 for r in results if r)
    print(f"\nSummary: {passed}/{len(results)} Z3 SMT checks PASSED (Theorems 1-7 & 9 PROVED UNSAT, Theorem 8 Sanity SAT)")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())


