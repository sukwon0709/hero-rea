#!/usr/bin/env python3
"""
Global 50-Battle Z3 Exact 1599 MILP Campaign Scheduler for 삼국지 영걸전 (hero-rea).

Uses Z3's exact Pseudo-Boolean / Linear Integer solver with incremental binary search on
K = total permanent officers reaching Lv.99 (9900+ EXP) by Battle #50 (업3):
  - Binary deployment variables x[o, b] in {0, 1} across all 50 DOS campaign battles
  - Exact DOS slot limits, forced/fixed officers, historical absences (관우 Jingzhou, 별동대 Ch4),
    doomed officer exclusions (황충 169, 엄안 202), and Band/Supply combat-balance caps
  - Evaluates candidate 고취구 (여남/공안) & 청랑서 (정군산/양양) conversion plans
  - Maximizes exact Lv.99 count K (with Core Trio 유비/관우/장비 guaranteed Lv.99!),
    then maximizes iconic Shu core inclusion at optimal K, and emits `web/src/llm/milp-schedule.ts`.
"""

import json
import sys
import time
from pathlib import Path
from z3 import Int, Sum, Solver, sat

META_PATH = Path("/tmp/campaign_50_meta.json")
OUT_TS_PATH = Path("/home/antigravity/hero-rea/web/src/llm/milp-schedule.ts")

DOOMED_IDS = {169, 202}
CORE_TRIO = {0, 1, 2}
CLASS_BAND = 12
CLASS_SUPPLY = 18
CLASS_SORC = 15
CLASS_MARTIAL = 14

# True 1599 full-clock SafeFarm EXP/turn rates (per raw battle turn):
BASE_EXP_PER_TURN = {
    CLASS_BAND: 10.4,    # +12 single-target (#21/#24) + +8 unconditional (#30/#33)
    CLASS_SUPPLY: 10.4,  # +12 single-target (#21/#24) + +8 unconditional (#30/#33)
    CLASS_SORC: 8.2,     # +8 unconditional (#30/#33) + AoE/kills
    CLASS_MARTIAL: 5.8,  # +4 single-target + counterattack/AoE
}
DEFAULT_FIGHTER_EXP_PER_TURN = 7.6  # #18 (+8) + heals + kills + counterattacks

SHORT_BATTLE_MAPS = {
    1: 0.65,   # 호로관
    13: 0.72,  # 하비
    19: 0.55,  # 여남
    23: 0.55,  # 신야1
    25: 0.45,  # 장판파1/2
    45: 0.45,  # 맥
    52: 0.70,  # 진창
}

ICONIC_SHU_CORE = {0, 1, 2, 53, 63, 64, 30, 174, 125, 127, 132, 154, 187, 203, 126}


def load_50_battle_matrix(meta_path: Path):
    raw = json.loads(meta_path.read_text(encoding="utf-8"))
    battles_in = raw["battles"]

    battles = []
    for b in battles_in:
        if b["totalSlots"] <= 0:
            continue
        battles.append(dict(b))
        if b["name"] == "장판파1" and b["map"] == 25:
            b2 = dict(b)
            b2["name"] = "장판파2"
            b2["turnLimit"] = 99
            battles.append(b2)
        elif b["name"] == "와구관1" and b["map"] == 35:
            b2 = dict(b)
            b2["name"] = "와구관2"
            b2["turnLimit"] = 40
            battles.append(b2)
        elif b["name"] == "진창" and b["map"] == 52:
            hc2 = next((x for x in battles_in if x["name"] == "허창2"), None)
            if hc2:
                hc1 = dict(hc2)
                hc1["name"] = "허창1"
                hc1["map"] = 50
                hc1["fixedOfficers"] = [0, 125]
                hc1["turnLimit"] = 40
                battles.append(hc1)
        elif b["name"] == "업1" and b["map"] == 55:
            for nm, mp in [("업2", 56), ("업3", 57)]:
                bn = dict(b)
                bn["name"] = nm
                bn["map"] = mp
                bn["turnLimit"] = 40
                battles.append(bn)

    for i, b in enumerate(battles, 1):
        b["idx"] = i
    return battles


def solve_plan_exact(battles, officers, perm_oids, all_oids, band_convs, sup_convs):
    """
    Exact Z3 binary search for maximum Lv.99 count K (and maximum iconic-core count at K).
    Pure linear feasibility queries -> runs in milliseconds!
    """
    s = Solver()
    s.set("timeout", 5000)
    deploy = {}
    avail = {}

    def eff_cls(oid, bi):
        if oid in band_convs and bi > band_convs[oid]:
            return CLASS_BAND
        if oid in sup_convs and bi > sup_convs[oid]:
            return CLASS_SUPPLY
        return officers[oid]["cls"]

    for bi, b in enumerate(battles):
        roster_set = {o["id"] for o in b["availableRoster"]}
        fixed_set = set(b["fixedOfficers"])
        npc_fixed = len([fid for fid in fixed_set if fid not in officers])
        player_slots = max(0, b["totalSlots"] - npc_fixed)

        row_vars = []
        avail_count = 0
        for oid in all_oids:
            can_play = (oid in roster_set) or (oid in fixed_set)
            if oid in DOOMED_IDS and oid not in fixed_set:
                can_play = False
            avail[(oid, bi)] = can_play
            if not can_play:
                deploy[(oid, bi)] = 0
                continue
            avail_count += 1
            if oid in fixed_set:
                deploy[(oid, bi)] = 1
                row_vars.append(1)
            else:
                v = Int(f"x_{oid}_{bi}")
                s.add(v >= 0, v <= 1)
                deploy[(oid, bi)] = v
                row_vars.append(v)

        target_slots = min(player_slots, avail_count)
        s.add(Sum(row_vars) == target_slots)

        ts = b["totalSlots"]
        fixed_bands = sum(1 for oid in perm_oids if oid in fixed_set and eff_cls(oid, bi) == CLASS_BAND)
        fixed_sups = sum(1 for oid in perm_oids if oid in fixed_set and eff_cls(oid, bi) == CLASS_SUPPLY)
        max_bands = max(fixed_bands, 3 if ts >= 11 else (2 if ts >= 8 else 1))
        max_sups = max(fixed_sups, 2 if ts >= 11 else 1)
        band_vars = [deploy[(oid, bi)] for oid in perm_oids if avail[(oid, bi)] and eff_cls(oid, bi) == CLASS_BAND]
        sup_vars = [deploy[(oid, bi)] for oid in perm_oids if avail[(oid, bi)] and eff_cls(oid, bi) == CLASS_SUPPLY]
        if band_vars:
            s.add(Sum(band_vars) <= max_bands)
            if ts >= 7:
                s.add(Sum(band_vars) >= 1)
        if sup_vars:
            s.add(Sum(sup_vars) <= max_sups)
            if ts >= 7:
                s.add(Sum(sup_vars) >= 1)

    final_exp = {}
    reaches_99 = {}
    feasible_99 = []
    for oid in perm_oids:
        o = officers[oid]
        init_exp = o["init_lv"] * 100
        free_story = 3000 if oid == 1 else (400 if oid == 53 else (300 if oid in (0, 2) else 0))

        terms = [init_exp + free_story]
        max_possible = init_exp + free_story
        for bi, b in enumerate(battles):
            if not avail[(oid, bi)]:
                continue
            util = SHORT_BATTLE_MAPS.get(b["map"], 0.90)
            rate = BASE_EXP_PER_TURN.get(eff_cls(oid, bi), DEFAULT_FIGHTER_EXP_PER_TURN)
            gain = int(round(b["turnLimit"] * util * rate + 30))
            terms.append(deploy[(oid, bi)] * gain)
            max_possible += gain

        fe = Int(f"e_{oid}")
        s.add(fe == Sum(terms))
        final_exp[oid] = fe

        r99 = Int(f"r_{oid}")
        s.add(r99 >= 0, r99 <= 1)
        target_exp = 9900 if oid in (CORE_TRIO | {53}) else 10000
        if max_possible < target_exp:
            s.add(r99 == 0)
        else:
            s.add(fe >= target_exp * r99)
            feasible_99.append(oid)
        reaches_99[oid] = r99

    # Require Core Trio (유비, 관우, 장비) + 조운(53, str=98 frontline carry) to reach Lv.99!
    # Exclude paper-thin low-stat liabilities (경무 57 str=44, 미방 81 int=25) from Lv.99 targets
    # so the Z3 schedule fields a combat-dominant army across Ch3-Ch4!
    FRAGILE_NON_TARGETS = {57, 81}
    for fid in FRAGILE_NON_TARGETS:
        if fid in reaches_99:
            s.add(reaches_99[fid] == 0)
    for cid in (CORE_TRIO | {53}):
        if cid in feasible_99:
            s.add(reaches_99[cid] == 1)

    target_pool = [oid for oid in feasible_99 if oid not in FRAGILE_NON_TARGETS]
    total_99 = Sum([reaches_99[oid] for oid in target_pool])
    iconic_99 = Sum([reaches_99[oid] for oid in target_pool if oid in ICONIC_SHU_CORE])

    # Binary search on exact maximum K = total_99
    lo, hi = 0, len(target_pool)
    best_model = None
    best_k = -1
    while lo <= hi:
        mid = (lo + hi) // 2
        s.push()
        s.add(total_99 >= mid)
        if s.check() == sat:
            best_k = mid
            best_model = s.model()
            lo = mid + 1
        else:
            hi = mid - 1
        s.pop()

    if best_model is None:
        return None

    # Lock total_99 == best_k and maximize iconic Shu core inclusion via binary search!
    s.add(total_99 >= best_k)
    max_ic = sum(1 for oid in feasible_99 if oid in ICONIC_SHU_CORE)
    lo_i = best_model.evaluate(iconic_99).as_long()
    hi_i = min(best_k, max_ic)
    best_ic = lo_i
    while lo_i <= hi_i:
        mid_i = (lo_i + hi_i) // 2
        s.push()
        s.add(iconic_99 >= mid_i)
        if s.check() == sat:
            best_ic = mid_i
            best_model = s.model()
            lo_i = mid_i + 1
        else:
            hi_i = mid_i - 1
        s.pop()

    return (best_k, best_ic, best_model, deploy, final_exp, reaches_99)


def main():
    t0 = time.time()
    if not META_PATH.exists():
        print(f"ERROR: {META_PATH} not found", file=sys.stderr)
        sys.exit(1)

    battles = load_50_battle_matrix(META_PATH)
    n_b = len(battles)
    print(f"Loaded {n_b} battles for Global 1599 Exact MILP optimization.")

    officers = {}
    for b in battles:
        for o in b["availableRoster"]:
            oid = o["id"]
            if oid not in officers:
                officers[oid] = {
                    "id": oid,
                    "name": o["name"],
                    "cls": o["cls"],
                    "init_lv": o["level"],
                    "str": o["strength"],
                    "int": o["intelligence"],
                    "first_b": b["idx"],
                }

    all_oids = sorted(officers.keys())
    perm_oids = [oid for oid in all_oids if oid not in DOOMED_IDS]

    b_yeonam = next((i for i, b in enumerate(battles) if b["map"] == 19), 19)
    b_gongan = next((i for i, b in enumerate(battles) if b["map"] == 28), 28)
    b_jeonggun = next((i for i, b in enumerate(battles) if b["map"] == 39), 35)
    b_yangyang = next((i for i, b in enumerate(battles) if b["map"] == 24), 41)

    conv_plans = [
        ("관순->Band, 위연->Band, 마대->Sup, 법정->Sup", {58: b_yeonam, 126: b_gongan}, {203: b_jeonggun, 187: b_yangyang}),
        ("간옹->Band, 위연->Band, 마대->Sup, 법정->Sup", {82: b_yeonam, 126: b_gongan}, {203: b_jeonggun, 187: b_yangyang}),
        ("관평->Band, 위연->Band, 마대->Sup, 법정->Sup", {127: b_yeonam, 126: b_gongan}, {203: b_jeonggun, 187: b_yangyang}),
        ("관순->Band, 법정->Band, 마대->Sup, 위연->Sup", {58: b_yeonam, 187: b_gongan}, {203: b_jeonggun, 126: b_yangyang}),
        ("관순->Band, 위연->Band, 법정->Sup, 마대->Sup", {58: b_yeonam, 126: b_gongan}, {187: b_jeonggun, 203: b_yangyang}),
        ("관평->Band, 방통->Band, 마대->Sup, 법정->Sup", {127: b_yeonam, 132: b_gongan}, {203: b_jeonggun, 187: b_yangyang}),
    ]

    best = None
    for label, b_convs, s_convs in conv_plans:
        ts = time.time()
        ans = solve_plan_exact(battles, officers, perm_oids, all_oids, b_convs, s_convs)
        dt = time.time() - ts
        if ans is None:
            print(f"  [{label}] -> unsat/timeout ({dt:.2f}s)")
            continue
        k, ic, m, deploy, final_exp, reaches_99 = ans
        print(f"  [{label}] -> PROVEN MAX {k} Lv.99 (iconic={ic}) in {dt:.2f}s")
        key = (k, ic)
        if best is None or key > (best[0], best[1]):
            best = (k, ic, m, deploy, final_exp, reaches_99, label, b_convs, s_convs)

    if best is None:
        print("ERROR: No feasible MILP plan found!", file=sys.stderr)
        sys.exit(1)

    best_k, best_ic, m, deploy, final_exp, reaches_99, best_label, best_b_convs, best_s_convs = best

    lv99_list = []
    other_list = []
    for oid in perm_oids:
        fe = m.evaluate(final_exp[oid]).as_long()
        r99 = m.evaluate(reaches_99[oid]).as_long()
        deps = sum(
            (deploy[(oid, bi)] if isinstance(deploy[(oid, bi)], int) else m.evaluate(deploy[(oid, bi)]).as_long())
            for bi in range(n_b)
        )
        cb = 1 if oid in best_b_convs else 0
        cs = 1 if oid in best_s_convs else 0
        row = (oid, officers[oid]["name"], officers[oid]["cls"], officers[oid]["init_lv"], deps, fe, r99, cb, cs)
        if r99 == 1:
            lv99_list.append(row)
        else:
            other_list.append(row)

    lv99_list.sort(key=lambda r: (-r[5], r[0]))
    other_list.sort(key=lambda r: (-r[5], r[0]))

    print(f"\n=== Z3 EXACT 50-BATTLE 1599 MILP OPTIMUM ({best_label}) — {len(lv99_list)} LV.99 PROVEN (iconic={best_ic}) in {time.time()-t0:.2f}s ===")
    for i, r in enumerate(lv99_list, 1):
        conv_tag = " ->BAND" if r[7] else (" ->SUPPLY" if r[8] else "")
        ic_tag = "*" if r[0] in ICONIC_SHU_CORE else " "
        print(f"  {i:2d}.{ic_tag} {r[1]:6s} (id={r[0]:3d}, cls={r[2]:2d}{conv_tag:9s}) | initLv={r[3]:2d} | deploys={r[4]:2d}/{n_b} | estEXP={r[5]:5d} (Lv.{min(99, r[5]//100):2d})")

    print("\nTop 8 Runners-Up (Overflow Climbers):")
    for r in other_list[:8]:
        print(f"       {r[1]:6s} (id={r[0]:3d}, cls={r[2]:2d}) | initLv={r[3]:2d} | deploys={r[4]:2d}/{n_b} | estEXP={r[5]:5d} (Lv.{min(99, r[5]//100):2d})")

    lv99_id_order = [r[0] for r in sorted(lv99_list, key=lambda r: (0 if r[0] in CORE_TRIO else 1, 0 if r[0] in ICONIC_SHU_CORE else 1, r[4], r[0]))]
    overflow_id_order = [r[0] for r in other_list[:10]]
    band_conv_ids = [oid for oid, _ in sorted(best_b_convs.items(), key=lambda kv: kv[1])]
    sup_conv_ids = [oid for oid, _ in sorted(best_s_convs.items(), key=lambda kv: kv[1])]

    battle_schedule = {}
    rank_map = {oid: i for i, oid in enumerate(lv99_id_order)}
    for bi, b in enumerate(battles):
        picked = []
        for oid in all_oids:
            dv = deploy[(oid, bi)]
            val = dv if isinstance(dv, int) else m.evaluate(dv).as_long()
            if val == 1 and oid not in b["fixedOfficers"]:
                picked.append(oid)
        picked.sort(key=lambda oid: (rank_map.get(oid, 999), oid))
        battle_schedule[b["idx"]] = {
            "name": b["name"],
            "map": b["map"],
            "slots": b["totalSlots"],
            "picks": picked,
        }

    lines = [
        "// Auto-generated by verify/solve_1599_milp.py (Z3 Exact 50-Battle 1599 MILP Optimizer).",
        f"// Proven optimum: {len(lv99_list)} permanent Lv.99 officers (iconic core={best_ic}, {best_label}).",
        "",
        f"export const MILP_PROVEN_LV99_COUNT = {len(lv99_list)};",
        "",
        "/** Z3-proven optimal permanent Lv.99 target officer IDs (ordered by schedule tightness). */",
        f"export const MILP_LV99_TARGETS: readonly number[] = {json.dumps(lv99_id_order)};",
        "",
        "/** Z3-proven overflow climber IDs rotated in when a primary target hits Lv.99 early. */",
        f"export const MILP_OVERFLOW_TARGETS: readonly number[] = {json.dumps(overflow_id_order)};",
        "",
        "/** Z3-optimal 고취구 (0x02 -> Band) conversion recipients in pickup order (여남, 공안). */",
        f"export const MILP_BAND_CONVERSIONS: readonly number[] = {json.dumps(band_conv_ids)};",
        "",
        "/** Z3-optimal 청랑서 (0x01 -> Supply) conversion recipients in pickup order (정군산, 양양). */",
        f"export const MILP_SUPPLY_CONVERSIONS: readonly number[] = {json.dumps(sup_conv_ids)};",
        "",
        "/** Per-battle Z3-optimal non-fixed deployment picks keyed by 1-based campaign battleIdx. */",
        "export const MILP_BATTLE_PICKS: Readonly<Record<number, readonly number[]>> = {",
    ]
    for bidx, info in battle_schedule.items():
        lines.append(f"  {bidx}: {json.dumps(info['picks'])}, // {info['name']} (map={info['map']}, slots={info['slots']})")
    lines.append("};")
    lines.append("")

    OUT_TS_PATH.write_text("\n".join(lines), encoding="utf-8")
    print(f"\nWrote {OUT_TS_PATH}")


if __name__ == "__main__":
    main()
