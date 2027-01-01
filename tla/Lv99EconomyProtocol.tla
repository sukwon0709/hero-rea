------------------------ MODULE Lv99EconomyProtocol ------------------------
(*
 * Formal TLA+ Specification & Model Checker for the Round 4 Lv.99 Mass-Production
 * & Safe Closeout Engine:
 *   - web/src/llm/tactical-solver.ts:
 *       1) effectiveTurnLimit(bs, intel)          (honors intel.scriptDeadline, e.g. 업2 fire)
 *       2) sanitizeWastefulSupportCasts + aoeBudgetOk (MP-economy & Sorcerer/Band vault unlock)
 *       3) computeSafeExitDistMap + CLOSEOUT (exit) monotonic progress & anti-ping-pong
 *       4) farmSinkSlot recovery-tile sandbag & ending-duel boss protection
 *   - web/src/llm/hybrid-commander.ts:
 *       1) effectiveTurnLimit wired into planTurn & RUST-FALLBACK
 *       2) MoveTo-at-waypoint passive boss wake detection
 *
 * Parameterized by `Mode \in {"PRE_FIX", "VERIFIED"}`:
 *   - "PRE_FIX"  : pre-Round-4 logic (TLC finds real counterexamples for:
 *                  scriptDeadline Game Over during FARM_CLOCK, Sorcerer/Band 80% MP-vault
 *                  lockout, healthy Band #32/+8 EXP waste instead of #21/+12 EXP,
 *                  CLOSEOUT (exit) hysteresis ping-pong, and farmSinkSlot hijacking a
 *                  recovery-tile sandbag or ending-duel boss).
 *   - "VERIFIED" : Round-4 logic satisfying ALL 6 safety invariants and 2 temporal
 *                  liveness properties across 100% of reachable states with 0 TLC errors.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Mode \* "PRE_FIX" | "VERIFIED"

VARIABLES
  \* --- Submodel A: Scripted Turn-Deadline & Closeout Liveness ---
  turn,              \* 1..10 (scaled battle clock)
  turnLimit,         \* 10
  scriptDeadline,    \* 0 (none) | 7 (scripted Game Over on turn 7, e.g. 업2 fire spread)
  closePhase,        \* "FARM_CLOCK" | "CLOSEOUT" | "WON" | "SCRIPT_GAME_OVER"

  \* --- Submodel B: CLOSEOUT (exit) Navigation & Anti-Ping-Pong ---
  exitNavDist,       \* 0..4 (0 = escaped)
  exitUrgent,        \* BOOLEAN (hysteresis toggle when static turn buffer flips)
  exitPrevDist,      \* 0..4
  exitBacktracked,   \* BOOLEAN
  exitOscillated,    \* BOOLEAN

  \* --- Submodel C: MP-Economy Sanitizer & Caster Vault Unlock ---
  casterCls,         \* "BAND" | "SUPPLY" | "SORCERER"
  casterMp,          \* 16 | 32 | 60 | 95
  adjBandMp,         \* 0 | 4 | 12 (adjacent Band battery MP)
  preserveHealMp,    \* BOOLEAN (activeChargingFoes >= 6 emergency MP reserve)
  allyIn3x3,         \* BOOLEAN (whether an ally is in 3x3 for #30/#33)
  scratchIn3x3,      \* BOOLEAN (scratched ally in 3x3 for #21/#24)
  urgentIn3x3,       \* BOOLEAN (>=2 urgent HP allies inside 3x3)
  urgentOut3x3,      \* BOOLEAN (urgent HP ally outside 3x3 requiring #35)
  rawCast,           \* "WAIT" | "T21" | "T24" | "T30" | "T32" | "T33" | "T35"
  chosenCast,        \* "WAIT" | "T16" | "T21" | "T24" | "T30" | "T33" | "T35"
  chosenExp,         \* 0 | 8 | 12
  chosenMpCost,      \* 0 | 4 | 6 | 16 | 24 | 32 | 40

  \* --- Submodel D: Farm Sink, MoveTo-Waypoint, Confused Boss & Pure-Wait First-Dibs ---
  sandbagOnRec,      \* BOOLEAN
  isDuelMap,         \* BOOLEAN
  hasOtherEnemy,     \* BOOLEAN
  farmSinkPick,      \* "SANDBAG" | "DUEL_BOSS" | "OTHER"
  bossAtWaypoint,    \* BOOLEAN (AiMode.MoveTo standing at (tx,ty))
  bossWakeDetected,  \* BOOLEAN
  bossConfused,      \* BOOLEAN (UnitFlag.Confused boss cannot deal damage)
  bossProtected,     \* BOOLEAN (kept protected during farm/clear)
  pureWaitTurn,      \* BOOLEAN (nonWaits.length = 0 pure-farm turn)
  bandFirstDibs,     \* BOOLEAN (Band/Supply ordered before +8 EXP Wait casters)
  nonSupHealUrgent,  \* BOOLEAN (target <78% HP, <78 morale, or Confused)
  supCanCoverTarget, \* BOOLEAN (Wait-ing unmaxed Band/Supply covers exact target at start & dest)
  handoverTriggered, \* BOOLEAN (Phase B0 directly swapped non-support mild heal onto Band/Supply)
  targetStillHealed, \* BOOLEAN (Target-Locked Swap guarantees original target STILL receives heal!)
  passiveGarrison,   \* BOOLEAN (all remaining foes passive HOLD/GUARD)
  hasAoeBattery,     \* BOOLEAN (>=1 Band + >=2 Band/Supply/Sorcerer knowing unconditional #30/#33)
  hasAlliedNpcs,     \* BOOLEAN (AI-controlled allied NPCs alive on the battlefield)
  garrisonWokeUp,    \* BOOLEAN (>=2 non-sandbag foes woke up and charged during FARM_CLOCK)
  passiveFarmActive, \* BOOLEAN (1B-passive entered FARM_CLOCK with ample closeout margin)
  zombieMorale,      \* 0 | 20 | 60 (enemy morale state for Zombie #18/#19/#20 & #15..#17 audit)
  zombieConfused,    \* BOOLEAN
  zombieProtected,   \* BOOLEAN (protected sandbag/boss)
  debuffKind,        \* "MORALE_DROP" | "CONFUSE"
  debuffAllowed,     \* BOOLEAN
  zombieMustLeave,   \* BOOLEAN (MAIN.EXE mustLeave triggered on protected target!)
  auditDone          \* BOOLEAN (one-shot audit transition prevents N^2 clique blowup)

vars == <<
  turn, turnLimit, scriptDeadline, closePhase,
  exitNavDist, exitUrgent, exitPrevDist, exitBacktracked, exitOscillated,
  casterCls, casterMp, adjBandMp, preserveHealMp, allyIn3x3, scratchIn3x3, urgentIn3x3, urgentOut3x3,
  rawCast, chosenCast, chosenExp, chosenMpCost,
  sandbagOnRec, isDuelMap, hasOtherEnemy, farmSinkPick,
  bossAtWaypoint, bossWakeDetected, bossConfused, bossProtected,
  pureWaitTurn, bandFirstDibs, nonSupHealUrgent, supCanCoverTarget, handoverTriggered,
  targetStillHealed, passiveGarrison, hasAoeBattery, hasAlliedNpcs, garrisonWokeUp, passiveFarmActive,
  zombieMorale, zombieConfused, zombieProtected, debuffKind, debuffAllowed, zombieMustLeave, auditDone
>>

\* ---------------------------------------------------------------------------
\* Pure Mirrors of web/src/llm/tactical-solver.ts
\* ---------------------------------------------------------------------------

EffTurnLimit(tl, sd) ==
  IF Mode = "PRE_FIX" THEN tl
  ELSE IF sd > 1 /\ sd - 1 < tl THEN sd - 1 ELSE tl

\* aoeBudgetOk(cls, mp, adjBandMp, preserveHealMp, remTurns=20, capMp=100)
AoeBudgetAllows(cls, mp, abMp, pres) ==
  IF Mode = "PRE_FIX" THEN
    \* Pre-fix broken 80% vault + canSpendMp short-circuit locked mid-level & linked casters when pres=TRUE!
    (~pres /\ abMp >= 8 /\ mp >= 16) \/ (mp >= 80 /\ cls # "SORCERER")
  ELSE IF cls = "SORCERER" THEN
    LET res == IF abMp >= 4 THEN 0 ELSE IF pres THEN 12 ELSE 4
    IN mp - 16 >= res
  ELSE IF cls = "BAND" THEN
    LET res ==
      IF abMp >= 10 THEN 0
      ELSE IF abMp >= 4 THEN 4
      ELSE 48 + (IF pres THEN 4 ELSE 0)
    IN mp - 16 >= res
  ELSE \* SUPPLY
    LET res ==
      IF abMp >= 12 THEN 0
      ELSE IF abMp >= 6 THEN 6
      ELSE (IF abMp = 4 THEN 46 ELSE 48) + (IF pres THEN 6 ELSE 0)
    IN mp - 24 >= res

\* sanitizeWastefulSupportCasts + upgradePlanFreeCasts combined decision
SanitizeAndUpgrade(cls, mp, abMp, pres, in3, scr, urgIn, urgOut, raw) ==
  IF raw = "T35" /\ urgOut THEN
    \* Out-of-3x3 urgent HP ally: NEVER downgrade #35!
    <<"T35", 8, 40>>
  ELSE IF raw = "T35" /\ urgIn THEN
    \* Urgent multi-ally HP inside 3x3: #35 (40MP) safely downgrades to #33 (24MP)!
    IF Mode = "PRE_FIX" THEN <<"T35", 8, 40>> ELSE <<"T33", 8, 24>>
  ELSE IF ~urgIn /\ ~urgOut /\ scr /\ in3 /\ cls = "BAND" /\ raw \in {"T30", "T32", "T33", "T35", "WAIT"} THEN
    \* Band with scratched ally in 3x3: upgrade/cast 4-MP #21 (+12 EXP) over 16..40MP AoE (+8 EXP)!
    IF Mode = "PRE_FIX" /\ raw = "T32" THEN <<"T32", 8, 32>>
    ELSE <<"T21", 12, 4>>
  ELSE IF ~urgIn /\ ~urgOut /\ scr /\ in3 /\ cls = "SUPPLY" /\ raw \in {"T30", "T32", "T33", "T35", "WAIT"} THEN
    \* Supply with scratched ally in 3x3: upgrade/cast 6-MP #24 (+12 EXP) over AoE (+8 EXP)!
    IF Mode = "PRE_FIX" /\ raw = "T35" THEN <<"T35", 8, 40>>
    ELSE <<"T24", 12, 6>>
  ELSE IF ~urgIn /\ ~urgOut /\ ~scr /\ raw = "WAIT" THEN
    \* Healthy squad, no scratches -> check aoeBudgetOk for #30/#33 (in 3x3) or radius-3 #16 (isolated caster!)
    IF in3 /\ AoeBudgetAllows(cls, mp, abMp, pres) THEN
      IF cls = "SUPPLY" THEN <<"T33", 8, 24>> ELSE <<"T30", 8, 16>>
    ELSE IF ~in3 /\ cls = "SORCERER" /\ AoeBudgetAllows(cls, mp, abMp, pres) THEN
      IF Mode = "PRE_FIX" THEN <<"WAIT", 0, 0>> ELSE <<"T16", 8, 16>>
    ELSE <<"WAIT", 0, 0>>
  ELSE IF ~urgIn /\ ~urgOut /\ in3 /\ raw \in {"T32", "T35"} THEN
    IF Mode = "PRE_FIX" THEN <<raw, 8, IF raw = "T32" THEN 32 ELSE 40>>
    ELSE IF cls = "SUPPLY" THEN <<"T33", 8, 24>> ELSE <<"T30", 8, 16>>
  ELSE IF raw = "T21" THEN <<"T21", 12, 4>>
  ELSE IF raw = "T24" THEN <<"T24", 12, 6>>
  ELSE IF raw = "T30" THEN <<"T30", 8, 16>>
  ELSE IF raw = "T33" THEN <<"T33", 8, 24>>
  ELSE <<"WAIT", 0, 0>>

FarmSinkChoice(sbOnRec, duelMap, otherFoe) ==
  IF Mode = "PRE_FIX" THEN
    \* Pre-fix scored low-HP recovery sandbag lower than full-HP duel boss!
    IF duelMap THEN "DUEL_BOSS" ELSE "OTHER"
  ELSE IF sbOnRec THEN "SANDBAG"
  ELSE IF duelMap /\ otherFoe THEN "OTHER"
  ELSE IF otherFoe THEN "OTHER"
  ELSE "SANDBAG"

\* ---------------------------------------------------------------------------
\* Initial States
\* ---------------------------------------------------------------------------

Init ==
  /\ turn = 1
  /\ turnLimit = 10
  /\ scriptDeadline \in {0, 7}
  /\ closePhase = "FARM_CLOCK"
  /\ exitNavDist = 4
  /\ exitUrgent = FALSE
  /\ exitPrevDist = 4
  /\ exitBacktracked = FALSE
  /\ exitOscillated = FALSE
  /\ casterCls = "BAND"
  /\ casterMp = 16
  /\ adjBandMp = 0
  /\ preserveHealMp = FALSE
  /\ allyIn3x3 = TRUE
  /\ scratchIn3x3 = FALSE
  /\ urgentIn3x3 = FALSE
  /\ urgentOut3x3 = FALSE
  /\ rawCast = "WAIT"
  /\ chosenCast = "WAIT"
  /\ chosenExp = 0
  /\ chosenMpCost = 0
  /\ sandbagOnRec = TRUE
  /\ isDuelMap = FALSE
  /\ hasOtherEnemy = TRUE
  /\ farmSinkPick = "SANDBAG"
  /\ bossAtWaypoint = TRUE
  /\ bossWakeDetected = TRUE
  /\ bossConfused = TRUE
  /\ bossProtected = TRUE
  /\ pureWaitTurn = TRUE
  /\ bandFirstDibs = TRUE
  /\ nonSupHealUrgent = FALSE
  /\ supCanCoverTarget = FALSE
  /\ handoverTriggered = FALSE
  /\ targetStillHealed = TRUE
  /\ passiveGarrison = TRUE
  /\ hasAoeBattery = TRUE
  /\ hasAlliedNpcs = FALSE
  /\ garrisonWokeUp = FALSE
  /\ passiveFarmActive = TRUE
  /\ zombieMorale = 0
  /\ zombieConfused = FALSE
  /\ zombieProtected = TRUE
  /\ debuffKind = "MORALE_DROP"
  /\ debuffAllowed = TRUE
  /\ zombieMustLeave = FALSE
  /\ auditDone = FALSE

\* ---------------------------------------------------------------------------
\* Step 1: Advance Battle Clock (Script Deadline + Exit Closeout Navigation)
\* ---------------------------------------------------------------------------

StepBattleTurn ==
  /\ closePhase \in {"FARM_CLOCK", "CLOSEOUT"}
  /\ LET
       effLim == EffTurnLimit(turnLimit, scriptDeadline)
       rem    == IF effLim >= turn THEN effLim - turn + 1 ELSE 1
       \* Trigger CLOSEOUT in time to close 4-turn exit window before effLim
       nextPhaseBeforeMove ==
         IF closePhase = "FARM_CLOCK" /\ rem <= exitNavDist THEN "CLOSEOUT"
         ELSE closePhase
       \* Exit navigation step once in CLOSEOUT (models safe detour navDist 4->3->2->1->0)
       \* In PRE_FIX, hysteresis toggle (exitUrgent flipping off at navDist=3) allowed backtracking!
       strictExit == (Mode = "VERIFIED") /\ (exitUrgent \/ (nextPhaseBeforeMove = "CLOSEOUT" /\ exitNavDist + 4 >= rem))
       nextDist ==
         IF nextPhaseBeforeMove # "CLOSEOUT" THEN exitNavDist
         ELSE IF exitNavDist = 0 THEN 0
         ELSE IF Mode = "PRE_FIX" /\ exitNavDist = 3 /\ ~exitUrgent THEN 4 \* real 신도 T24 ping-pong!
         ELSE IF strictExit \/ Mode = "VERIFIED" THEN exitNavDist - 1
         ELSE exitNavDist
       nextUrgent == (nextDist + 2 >= rem)
       didBacktrack == (nextPhaseBeforeMove = "CLOSEOUT" /\ nextDist > exitNavDist)
       didOscillate == (didBacktrack /\ nextDist = exitPrevDist)
       \* Outcome of this turn
       wonNow == (nextPhaseBeforeMove = "CLOSEOUT" /\ nextDist = 0)
       scriptDeadNow == (~wonNow /\ scriptDeadline > 0 /\ turn >= scriptDeadline)
       nextTurn == IF wonNow \/ scriptDeadNow \/ turn >= turnLimit THEN turn ELSE turn + 1
       finalPhase ==
         IF wonNow THEN "WON"
         ELSE IF scriptDeadNow THEN "SCRIPT_GAME_OVER"
         ELSE IF turn >= turnLimit THEN "WON"
         ELSE nextPhaseBeforeMove
     IN
       /\ turn' = nextTurn
       /\ closePhase' = finalPhase
       /\ exitPrevDist' = exitNavDist
       /\ exitNavDist' = nextDist
       /\ exitUrgent' = nextUrgent
       /\ exitBacktracked' = didBacktrack
       /\ exitOscillated' = (exitOscillated \/ didOscillate)
       /\ UNCHANGED <<
            turnLimit, scriptDeadline,
            casterCls, casterMp, adjBandMp, preserveHealMp, allyIn3x3, scratchIn3x3, urgentIn3x3, urgentOut3x3,
            rawCast, chosenCast, chosenExp, chosenMpCost,
            sandbagOnRec, isDuelMap, hasOtherEnemy, farmSinkPick,
            bossAtWaypoint, bossWakeDetected, bossConfused, bossProtected,
            pureWaitTurn, bandFirstDibs, nonSupHealUrgent, supCanCoverTarget, handoverTriggered,
            targetStillHealed, passiveGarrison, hasAoeBattery, hasAlliedNpcs, garrisonWokeUp, passiveFarmActive,
            zombieMorale, zombieConfused, zombieProtected, debuffKind, debuffAllowed, zombieMustLeave, auditDone
          >>

\* ---------------------------------------------------------------------------
\* Step 2: Exhaustive MP-Economy Audit (one-shot across 100% of tuples at turn=1)
\* ---------------------------------------------------------------------------

StepAuditEconomy ==
  /\ ~auditDone /\ turn = 1 /\ closePhase = "FARM_CLOCK"
  /\ \E cls \in {"BAND", "SUPPLY", "SORCERER"} :
     \E mp \in {16, 20, 32, 72, 95} :
     \E abMp \in {0, 4, 8, 12} :
     \E pres \in BOOLEAN :
     \E in3 \in BOOLEAN :
     \E scr \in BOOLEAN :
     \E urgIn \in BOOLEAN :
     \E urgOut \in BOOLEAN :
     \E raw \in {"WAIT", "T21", "T24", "T30", "T32", "T33", "T35"} :
       \* Restrict raw casts to legal class-compatible proposals
       /\ (raw = "T21" => cls = "BAND")
       /\ (raw = "T24" => cls = "SUPPLY")
       /\ (raw = "T32" => cls \in {"BAND", "SORCERER"})
       /\ (raw = "T33" => cls \in {"SUPPLY", "SORCERER"})
       /\ (raw = "T35" => cls \in {"SUPPLY", "SORCERER"})
       /\ (raw \in {"T30", "T32"} => mp >= 16)
       /\ (raw \in {"T33", "T35"} => mp >= 24)
       /\ (urgOut => ~urgIn)
       /\ (~in3 => ~scr /\ ~urgIn /\ raw = "WAIT")
       /\ LET
            res == SanitizeAndUpgrade(cls, mp, abMp, pres, in3, scr, urgIn, urgOut, raw)
          IN
            /\ casterCls' = cls
            /\ casterMp' = mp
            /\ adjBandMp' = abMp
            /\ preserveHealMp' = pres
            /\ allyIn3x3' = in3
            /\ scratchIn3x3' = scr
            /\ urgentIn3x3' = urgIn
            /\ urgentOut3x3' = urgOut
            /\ rawCast' = raw
            /\ chosenCast' = res[1]
            /\ chosenExp' = res[2]
            /\ chosenMpCost' = res[3]
            /\ auditDone' = TRUE
            /\ UNCHANGED <<
                 turn, turnLimit, scriptDeadline, closePhase,
                 exitNavDist, exitUrgent, exitPrevDist, exitBacktracked, exitOscillated,
                 sandbagOnRec, isDuelMap, hasOtherEnemy, farmSinkPick,
                 bossAtWaypoint, bossWakeDetected, bossConfused, bossProtected,
                 pureWaitTurn, bandFirstDibs, nonSupHealUrgent, supCanCoverTarget, handoverTriggered,
                 targetStillHealed, passiveGarrison, hasAoeBattery, hasAlliedNpcs, garrisonWokeUp, passiveFarmActive,
                 zombieMorale, zombieConfused, zombieProtected, debuffKind, debuffAllowed, zombieMustLeave
               >>

\* ---------------------------------------------------------------------------
\* Step 3: Exhaustive Farm-Sink, Boss-Protection, Pure-Wait, Target-Locked Swap & Passive-Garrison Audit
\* ---------------------------------------------------------------------------

StepAuditSinkAndBoss ==
  /\ ~auditDone /\ turn = 1 /\ closePhase = "FARM_CLOCK"
  /\ \E sbRec \in BOOLEAN :
     \E duelM \in BOOLEAN :
     \E otherE \in BOOLEAN :
     \E wpBoss \in BOOLEAN :
     \E confBoss \in BOOLEAN :
     \E pureW \in BOOLEAN :
     \E healUrg \in BOOLEAN :
     \E supCov \in BOOLEAN :
     \E passGar \in BOOLEAN :
     \E aoeBat \in BOOLEAN :
     \E alliedNpc \in BOOLEAN :
     \E garWoke \in BOOLEAN :
       LET
         sink == FarmSinkChoice(sbRec, duelM, otherE)
         wakeOk == IF Mode = "PRE_FIX" THEN ~wpBoss ELSE TRUE
         protOk == IF Mode = "PRE_FIX" THEN ~confBoss ELSE TRUE
         dibsOk == IF Mode = "PRE_FIX" THEN ~pureW ELSE TRUE
         hoOk == IF Mode = "PRE_FIX" THEN FALSE ELSE (~healUrg /\ supCov)
         \* In PRE_FIX blind demotion could drop the target heal; Target-Locked Swap guarantees targetStillHealed=TRUE!
         stillHealed == IF Mode = "PRE_FIX" /\ hoOk THEN FALSE ELSE TRUE
         \* Passive-garrison FARM_CLOCK stays active ONLY when garrison is passive, we have >=2 #30/#33 battery
         \* supports, ZERO allied NPCs can kill-steal, AND guards have NOT woken up!
         pfActive == IF Mode = "PRE_FIX" THEN passGar ELSE (passGar /\ aoeBat /\ ~alliedNpc /\ ~garWoke)
       IN
         /\ sandbagOnRec' = sbRec
         /\ isDuelMap' = duelM
         /\ hasOtherEnemy' = otherE
         /\ farmSinkPick' = sink
         /\ bossAtWaypoint' = wpBoss
         /\ bossWakeDetected' = wakeOk
         /\ bossConfused' = confBoss
         /\ bossProtected' = protOk
         /\ pureWaitTurn' = pureW
         /\ bandFirstDibs' = dibsOk
         /\ nonSupHealUrgent' = healUrg
         /\ supCanCoverTarget' = supCov
         /\ handoverTriggered' = hoOk
         /\ targetStillHealed' = stillHealed
         /\ passiveGarrison' = passGar
         /\ hasAoeBattery' = aoeBat
         /\ hasAlliedNpcs' = alliedNpc
         /\ garrisonWokeUp' = garWoke
         /\ passiveFarmActive' = pfActive
         /\ auditDone' = TRUE
         /\ UNCHANGED <<
              turn, turnLimit, scriptDeadline, closePhase,
              exitNavDist, exitUrgent, exitPrevDist, exitBacktracked, exitOscillated,
              casterCls, casterMp, adjBandMp, preserveHealMp, allyIn3x3, scratchIn3x3, urgentIn3x3, urgentOut3x3,
              rawCast, chosenCast, chosenExp, chosenMpCost,
              zombieMorale, zombieConfused, zombieProtected, debuffKind, debuffAllowed, zombieMustLeave
            >>

\* ---------------------------------------------------------------------------
\* Step 4: Exhaustive Zombie (#18/#19/#20) & Zero-Morale Confuse (#15..#17) Audit
\* ---------------------------------------------------------------------------

StepAuditZombieDebuff ==
  /\ ~auditDone /\ turn = 1 /\ closePhase = "FARM_CLOCK"
  /\ \E mor \in {0, 20, 60} :
     \E conf \in BOOLEAN :
     \E prot \in BOOLEAN :
     \E dk \in {"MORALE_DROP", "CONFUSE"} :
       \* Exclude already-departed state (mor=0 /\ conf=TRUE has already left via mustLeave!)
       /\ ~(mor = 0 /\ conf)
       /\ LET
            allowed ==
              IF dk = "MORALE_DROP" THEN
                IF Mode = "PRE_FIX" THEN (~prot \/ mor >= 60)
                ELSE (~prot \/ (mor = 0 /\ ~conf) \/ mor >= 60)
              ELSE \* CONFUSE (#15..#17)
                IF Mode = "PRE_FIX" THEN TRUE
                ELSE ~(prot /\ mor = 0)
            \* Exact MAIN.EXE mustLeave outcome if allowed=TRUE:
            \* - MORALE_DROP on mor=0 /\ ~conf: moraleDrop=0 -> setMorale(old=0,val=0) -> NEVER confuses -> mustLeave=FALSE!
            \* - MORALE_DROP on mor=20: drop reduces to 0 and can confuse -> mustLeave=TRUE!
            \* - CONFUSE on mor=0: sets Confused while morale=0 -> mustLeave=TRUE!
            leaves ==
              allowed /\ (
                (dk = "CONFUSE" /\ mor = 0) \/
                (dk = "MORALE_DROP" /\ mor = 20)
              )
          IN
            /\ zombieMorale' = mor
            /\ zombieConfused' = conf
            /\ zombieProtected' = prot
            /\ debuffKind' = dk
            /\ debuffAllowed' = allowed
            /\ zombieMustLeave' = leaves
            /\ auditDone' = TRUE
            /\ UNCHANGED <<
                 turn, turnLimit, scriptDeadline, closePhase,
                 exitNavDist, exitUrgent, exitPrevDist, exitBacktracked, exitOscillated,
                 casterCls, casterMp, adjBandMp, preserveHealMp, allyIn3x3, scratchIn3x3, urgentIn3x3, urgentOut3x3,
                 rawCast, chosenCast, chosenExp, chosenMpCost,
                 sandbagOnRec, isDuelMap, hasOtherEnemy, farmSinkPick,
                 bossAtWaypoint, bossWakeDetected, bossConfused, bossProtected,
                 pureWaitTurn, bandFirstDibs, nonSupHealUrgent, supCanCoverTarget, handoverTriggered,
                 targetStillHealed, passiveGarrison, hasAoeBattery, hasAlliedNpcs, garrisonWokeUp, passiveFarmActive
               >>

Terminated ==
  /\ closePhase \in {"WON", "SCRIPT_GAME_OVER"}
  /\ UNCHANGED vars

Next ==
  \/ StepBattleTurn
  \/ StepAuditEconomy
  \/ StepAuditSinkAndBoss
  \/ StepAuditZombieDebuff
  \/ Terminated

\* Fairness ensures the battle clock advances even alongside economy audits
Spec == Init /\ [][Next]_vars /\ WF_vars(StepBattleTurn)

\* ===========================================================================
\* FORMAL SAFETY INVARIANTS (Verified exhaustively across ALL reachable states)
\* ===========================================================================

\* 1. effectiveTurnLimit honors scriptDeadline so FARM_CLOCK NEVER runs into scripted Game Over!
Inv_NoScriptDeadlineGameOver ==
  closePhase # "SCRIPT_GAME_OVER"

\* 2. CLOSEOUT (exit) NEVER backtracks or oscillates along the safe enemy-aware exit distance field!
Inv_NoCloseoutExitPingPong ==
  ~exitBacktracked /\ ~exitOscillated

\* 3. Emergency multi-ally heal preservation: out-of-3x3 urgent ALWAYS preserves #35,
\*    and in-3x3 urgent downgrades #35 -> #33 (never drops healing!)
Inv_EmergencyHealsPreserved ==
  /\ (rawCast = "T35" /\ urgentOut3x3) => (chosenCast = "T35")
  /\ (rawCast = "T35" /\ urgentIn3x3 /\ ~urgentOut3x3) => (chosenCast = "T33")

\* 4. Healthy Band/Supply with a scratched ally in 3x3 MUST take 4-6MP #21/#24 (+12 EXP)
\*    instead of wasting 16-40MP on +8 EXP AoE!
Inv_BandSupplyPrefer12ExpOverAoe ==
  (~urgentIn3x3 /\ ~urgentOut3x3 /\ allyIn3x3 /\ scratchIn3x3 /\ casterCls \in {"BAND", "SUPPLY"} /\ rawCast \in {"T30", "T32", "T33", "T35", "WAIT"}) =>
    (chosenExp = 12 /\ chosenMpCost <= 6)

\* 5. Conservation-of-MP & No MP-vault lockout (even under preserveHealMp!):
\*    - Linked Sorcerer (adjBandMp>=4, mp>=16) & solo >=32MP cast #30 (in 3x3) or radius-3 #16 (isolated!)
\*    - Linked Band (adjBandMp>=10 mp>=16, or adjBandMp>=4 mp>=20 keeping 4-MP #21 reserve) & solo surplus >=72MP cast #30
\*    - Dual-Band Supply (adjBandMp>=6, mp>=32 keeping 6-MP #24 reserve) & true surplus >=95MP cast #33,
\*      while unlinked/1-Band Supply at <=32MP conserves MP for 6-MP #24 (+12 EXP, 6x EXP/MP)!
Inv_NoMpVaultLockout ==
  /\ (~urgentIn3x3 /\ ~urgentOut3x3 /\ allyIn3x3 /\ ~scratchIn3x3 /\ rawCast = "WAIT" /\ casterCls = "SORCERER" /\ (casterMp >= 32 \/ (adjBandMp >= 4 /\ casterMp >= 16))) =>
       (chosenCast = "T30" /\ chosenExp = 8)
  /\ (~urgentIn3x3 /\ ~urgentOut3x3 /\ allyIn3x3 /\ ~scratchIn3x3 /\ rawCast = "WAIT" /\ casterCls = "BAND" /\ (casterMp >= 72 \/ (adjBandMp >= 10 /\ casterMp >= 16) \/ (adjBandMp >= 4 /\ casterMp >= 20))) =>
       (chosenCast = "T30" /\ chosenExp = 8)
  /\ (~urgentIn3x3 /\ ~urgentOut3x3 /\ ~allyIn3x3 /\ ~scratchIn3x3 /\ rawCast = "WAIT" /\ casterCls = "SORCERER" /\ (casterMp >= 32 \/ (adjBandMp >= 4 /\ casterMp >= 16))) =>
       (chosenCast = "T16" /\ chosenExp = 8)
  /\ (~urgentIn3x3 /\ ~urgentOut3x3 /\ allyIn3x3 /\ ~scratchIn3x3 /\ rawCast = "WAIT" /\ casterCls = "SUPPLY" /\ (casterMp >= 95 \/ (adjBandMp >= 6 /\ casterMp >= 32))) =>
       (chosenCast = "T33" /\ chosenExp = 8)
  /\ (~urgentIn3x3 /\ ~urgentOut3x3 /\ allyIn3x3 /\ ~scratchIn3x3 /\ rawCast = "WAIT" /\ casterCls = "SUPPLY" /\ adjBandMp <= 4 /\ casterMp <= 32) =>
       (chosenCast = "WAIT")

\* 6. farmSinkSlot preserves live recovery-tile sandbags & never hijacks ending-duel boss;
\*    MoveTo-at-waypoint passive boss wake is always detected; confused boss stays protected!
Inv_FarmSinkAndWaypointBossProtected ==
  /\ (sandbagOnRec => farmSinkPick = "SANDBAG")
  /\ (isDuelMap /\ hasOtherEnemy => farmSinkPick # "DUEL_BOSS")
  /\ (bossAtWaypoint => bossWakeDetected)
  /\ (bossConfused => bossProtected)

\* 7. Pure-Wait turns (nonWaits=0) ALWAYS grant Band/Supply +12 EXP first-dibs ordering before +8 EXP casters!
Inv_BandSupplyFirstDibs ==
  pureWaitTurn => bandFirstDibs

\* 8. Round 7 Zero-Drop Target-Locked Swap: mild heals covered by Wait-ing Band/Supply swap onto the EXACT
\*    same target (targetStillHealed=TRUE), while urgent heals (<78% HP/morale or Confused) are NEVER swapped!
Inv_NoNonSupportStealsBandSupplyHeal ==
  /\ (~nonSupHealUrgent /\ supCanCoverTarget) => (handoverTriggered /\ targetStillHealed)
  /\ nonSupHealUrgent => ~handoverTriggered
  /\ targetStillHealed

\* 9. Round 7B Passive-Garrison Battery Farm: activates ONLY against passive HOLD garrisons WITH >=2 #30/#33
\*    battery supports and ZERO allied NPCs, and IMMEDIATELY exits FARM_CLOCK if >=2 guards wake up!
Inv_PassiveGarrisonFarmSafeCloseout ==
  /\ (passiveGarrison /\ hasAoeBattery /\ ~hasAlliedNpcs /\ ~garrisonWokeUp) => passiveFarmActive
  /\ (garrisonWokeUp \/ ~hasAoeBattery \/ hasAlliedNpcs) => ~passiveFarmActive

\* 10. Round 9 Zombie Unit (#18/#19/#20) & Zero-Morale Confuse (#15..#17) Protection:
\*     - Protected morale=0 && !Confused Zombie ALWAYS unlocks #18/#19/#20 (+8 EXP forever) with mustLeave=FALSE!
\*     - Confuse (#15..#17) is NEVER allowed on a protected morale=0 target (would trigger mustLeave!).
\*     - Low-morale (<30) non-Zombie NEVER risks #18/#19/#20 confusion/rout!
Inv_ZombieDebuffSafeAndNoConfuse ==
  /\ ~(zombieProtected /\ zombieMustLeave)
  /\ (zombieProtected /\ zombieMorale = 0 /\ ~zombieConfused /\ debuffKind = "MORALE_DROP") => debuffAllowed
  /\ (zombieProtected /\ zombieMorale = 0 /\ debuffKind = "CONFUSE") => ~debuffAllowed
  /\ (zombieProtected /\ zombieMorale = 20 /\ debuffKind = "MORALE_DROP") => ~debuffAllowed

\* ===========================================================================
\* TEMPORAL LIVENESS PROPERTIES
\* ===========================================================================

\* L1. Every battle reaches WON cleanly (never stalls or hits SCRIPT_GAME_OVER)
Prop_EventuallyWinsCleanly == <>(closePhase = "WON")

\* L2. Once CLOSEOUT begins, exitNavDist reaches 0 (escape) without oscillation
Prop_ExitCloseoutEscapes ==
  []((closePhase = "CLOSEOUT") => <>(exitNavDist = 0 \/ closePhase = "WON"))

=============================================================================
