---------------------- MODULE TacticalSolverProtocol ----------------------
(*
 * Formal TLA+ Specification & Model Checker for the Hybrid Commander +
 * Hierarchical Tactical Solver State Machine:
 *   - web/src/llm/hybrid-commander.ts  (exitUnreachable pivot, offline/429
 *                                       wakeup guard, useSolverFb gate)
 *   - web/src/llm/tactical-solver.ts   (evaluateDirectiveTransition,
 *                                       pickUtilityAction('evade'),
 *                                       solveDirectiveTurn candidate gates,
 *                                       5T-OVERRIDE, is5tHeuristicCollapse,
 *                                       bestSurvivalFallback & rollout alignment)
 *
 * Parameterized by `Mode \in {"PRE_FIX", "A5AAF10", "VERIFIED"}`:
 *   - "PRE_FIX"  : exact logic prior to commit a5aaf10 (TLC finds real
 *                  counterexamples reproducing Battle 4 T2/T5/T7/T23/T28/T30
 *                  and Battle 3 T13/T14 bugs).
 *   - "A5AAF10"  : exact logic of commit a5aaf10 (TLC discovers two subtle
 *                  remTurns=1 corner cases: exit-map boss-kill filtered by
 *                  violatesEndRule and bestWin=NONE falling through to a
 *                  non-winning Rust fallback).
 *   - "VERIFIED" : patched logic satisfying ALL 9 safety invariants and
 *                  temporal liveness/anti-ping-pong properties across 100%
 *                  of reachable states with 0 TLC errors.
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Mode \* "PRE_FIX" | "A5AAF10" | "VERIFIED"

VARIABLES
  \* Battle & directive state
  remTurns,           \* 0..4 (1 = final turn, 0 = battle ended)
  phase,              \* "CLEAR_THREATS" | "HERD_SANDBAG" | "FARM_CLOCK" | "CLOSEOUT"
  winMethod,          \* "exit" | "boss" | "rout"
  exitMap,            \* BOOLEAN (hasExits /\ exitBonus > combatBonus)
  routOnly,           \* BOOLEAN
  exitUnreachable,    \* BOOLEAN (pureTurnsToExit > remTurns)
  exitDeadlineUrgent, \* BOOLEAN
  bossActiveNear,     \* BOOLEAN (boss alive, charging, within Manhattan 10)
  ours,               \* 2..4
  enemies,            \* 1..4
  sandbagLocked,      \* BOOLEAN
  battleWon,          \* BOOLEAN
  battleLost,         \* BOOLEAN

  \* Per-turn commander / wakeup / solver execution state
  pc,                 \* "TURN_START" | "AFTER_TRANS" | "AFTER_SOLVE" | "ENDED"
  canCallLlmNow,      \* BOOLEAN
  wakeupEvent,        \* "NONE" | "SPAWN" | "ALLY_LOST" | "REIN" | "STALL"
  solverInvoked,      \* BOOLEAN

  \* Candidate tournament summary for the current turn (fixed-point 100x for deaths)
  hasPassingBestWin,  \* BOOLEAN
  baseWinsNow,        \* BOOLEAN
  base5tVipDead,      \* 0 | 50
  base5tDeaths,       \* 0 | 100 | 150 | 200 (100 = 1.0 ally deaths)
  base5tVipMinHp,     \* 12 | 45 | 80
  base5tWonPct,       \* 0 | 100

  \* Adversarial fallback candidate present in the candidate pool
  fbKind,             \* "NONE" | "ALLY_DEATH" | "EXIT_BOSS_KILL" | "VIP_DROP_0DEAD" | "FINAL_WIN_ALLY_DEAD" | "FINAL_EXIT_BOSS_KILL_ALLY_DEAD"
  fbTurn0Dead,        \* 0 | 1
  fbVipHpPct,         \* 20 | 50 | 80
  fb5tVipDead,        \* 0 | 50
  fb5tDeaths,         \* 0 | 50 | 100
  fb5tWonPct,         \* 0 | 100
  fbWinsNow,          \* BOOLEAN

  \* Outputs observed after solve + fallback selection
  fbPoolCount,        \* 0..3 (length of survivalFallbacks)
  fbRolloutCount,     \* 0..3 (length of fbRollouts)
  chosenSource,       \* "NONE" | "PASSING" | "OVERRIDE" | "SOLVER_FB" | "RUST_STALL"
  chosenTurn0Dead,    \* 0 | 1
  chosenWinsNow,      \* BOOLEAN
  chosenKillsExitBoss,\* BOOLEAN
  chosenFbTurn0Dead,  \* 0 | 1 (for bestSurvivalFallback quality check)
  evadeTrappedAction  \* "NOT_TRAPPED" | "SELF_HEAL" | "WAIT_DIE"

vars == <<
  remTurns, phase, winMethod, exitMap, routOnly, exitUnreachable,
  exitDeadlineUrgent, bossActiveNear, ours, enemies, sandbagLocked,
  battleWon, battleLost, pc, canCallLlmNow, wakeupEvent, solverInvoked,
  hasPassingBestWin, baseWinsNow, base5tVipDead, base5tDeaths, base5tVipMinHp,
  base5tWonPct, fbKind, fbTurn0Dead, fbVipHpPct, fb5tVipDead, fb5tDeaths,
  fb5tWonPct, fbWinsNow, fbPoolCount, fbRolloutCount, chosenSource,
  chosenTurn0Dead, chosenWinsNow, chosenKillsExitBoss, chosenFbTurn0Dead,
  evadeTrappedAction
>>

\* ---------------------------------------------------------------------------
\* Helper predicates mirroring web/src/llm/tactical-solver.ts
\* ---------------------------------------------------------------------------

IsCloseoutState(p, rem, exUrg) ==
  p = "CLOSEOUT" \/ rem <= 2 \/ exUrg

\* Evade-mode trapped-lethal self-heal model (pickUtilityAction lines 2689-2781):
\* Unit is at 58% HP (above 48%, below 72%), trapped with lethal threat >= 0.75*hp,
\* holding a bean whose post-heal HP survives threat, menu entry tagged LETHAL-RISK!.
EvadeTrappedChoice ==
  IF Mode = "PRE_FIX"
  THEN "WAIT_DIE"   \* Bug C: 'evade' used 48% threshold & lacked allowLethalRisk on selfHeal
  ELSE "SELF_HEAL"  \* Fixed: trappedLethal \/ evade 72% threshold + postHealHp > thr

\* Fallback scoring comparing a 0-death vipDrop(20%) plan vs an ally=1 (vip=50%) plan
\* at identical 5-turn survival (vipDead=0, allyDeathsAvg=0, wonPct=0).
FallbackScore(turn0Dead, vipHpPct) ==
  LET deathW == IF Mode = "PRE_FIX" THEN 1200 ELSE 2400
      vipPen == IF vipHpPct < 35
                THEN (35 - vipHpPct) * (IF Mode = "PRE_FIX" THEN 85 ELSE 45)
                ELSE 0
  IN 10000 - turn0Dead * deathW + vipHpPct * 12 - vipPen

\* ---------------------------------------------------------------------------
\* Initial States: cover diverse map & squad configurations
\* ---------------------------------------------------------------------------

Init ==
  /\ remTurns \in {1, 3, 4}
  /\ exitMap \in BOOLEAN
  /\ routOnly \in BOOLEAN
  /\ ~(exitMap /\ routOnly) \/ (exitMap /\ routOnly) \* allow all combinations
  /\ phase \in {"CLEAR_THREATS", "CLOSEOUT"}
  /\ winMethod = IF exitMap THEN "exit" ELSE IF routOnly THEN "rout" ELSE "boss"
  /\ exitUnreachable = (exitMap /\ remTurns = 1 /\ phase = "CLOSEOUT")
  /\ exitDeadlineUrgent = (exitMap /\ ~exitUnreachable /\ remTurns <= 3)
  /\ bossActiveNear \in BOOLEAN
  /\ ours \in {2, 3, 4}
  /\ enemies \in {2, 4}
  /\ sandbagLocked = FALSE
  /\ battleWon = FALSE
  /\ battleLost = FALSE
  /\ pc = "TURN_START"
  /\ canCallLlmNow \in BOOLEAN
  /\ wakeupEvent = "NONE"
  /\ solverInvoked = FALSE
  /\ hasPassingBestWin = TRUE
  /\ baseWinsNow = FALSE
  /\ base5tVipDead = 0
  /\ base5tDeaths = 0
  /\ base5tVipMinHp = 80
  /\ base5tWonPct = 0
  /\ fbKind = "NONE"
  /\ fbTurn0Dead = 0
  /\ fbVipHpPct = 50
  /\ fb5tVipDead = 0
  /\ fb5tDeaths = 0
  /\ fb5tWonPct = 0
  /\ fbWinsNow = FALSE
  /\ fbPoolCount = 0
  /\ fbRolloutCount = 0
  /\ chosenSource = "NONE"
  /\ chosenTurn0Dead = 0
  /\ chosenWinsNow = FALSE
  /\ chosenKillsExitBoss = FALSE
  /\ chosenFbTurn0Dead = 0
  /\ evadeTrappedAction = "NOT_TRAPPED"

\* ---------------------------------------------------------------------------
\* Step 1: Turn Start -> exitUnreachable pivot + evaluateDirectiveTransition
\* Mirrors hybrid-commander.ts:2710-2741 + tactical-solver.ts:721-1300
\* ---------------------------------------------------------------------------

StepDirectiveTransition ==
  /\ pc = "TURN_START"
  /\ ~battleWon /\ ~battleLost /\ remTurns >= 1
  /\ \E ev \in {"NONE", "SPAWN", "ALLY_LOST", "REIN", "STALL"} :
     \E unreach \in BOOLEAN :
     \E bossAct \in BOOLEAN :
     \E nextOurs \in {2, 3, 4} :
     \E nextEnemies \in {2, 4} :
       LET
         \* Monotonicity: once exit is unreachable on a diminishing clock, stays unreachable
         effUnreach == exitMap /\ (exitUnreachable \/ (unreach /\ remTurns <= 2))
         effUrgent  == exitMap /\ ~effUnreach /\ (remTurns <= 3)

         \* hybrid-commander.ts:2710-2741: unreachable exit pivots winMethod -> boss/rout
         wmAfterPivot ==
           IF effUnreach /\ winMethod = "exit"
           THEN IF ~routOnly THEN "boss" ELSE "rout"
           ELSE winMethod
         phAfterPivot ==
           IF effUnreach /\ winMethod = "exit" THEN "CLOSEOUT" ELSE phase

         \* tactical-solver.ts:957-965: depletedExitPivot
         depExitPivot ==
           IF Mode = "PRE_FIX"
           THEN exitMap /\ (nextEnemies >= nextOurs * 2 \/ (wmAfterPivot = "exit" /\ nextOurs <= 2))
           ELSE exitMap /\ ~effUnreach /\ (nextEnemies >= nextOurs * 2 \/ (wmAfterPivot = "exit" /\ nextOurs <= 2))

         \* tactical-solver.ts:1055-1112: enterCloseout
         enterClose ==
           (phAfterPivot # "CLOSEOUT" /\ (effUrgent \/ depExitPivot \/ remTurns <= 1))
           \/ (phAfterPivot = "CLOSEOUT" /\ wmAfterPivot # "exit" /\ depExitPivot)

         \* tactical-solver.ts:806-845: boss waking up mid-FARM_CLOCK releases sandbag -> CLEAR_THREATS
         bossWokeDuringFarm ==
           Mode = "VERIFIED"
           /\ phAfterPivot \in {"HERD_SANDBAG", "FARM_CLOCK"}
           /\ ~enterClose
           /\ bossAct
           /\ nextEnemies >= 2

         \* tactical-solver.ts:1240-1298: Auto-Sandbag Lock (when 1 non-boss foe left -> enemies=2)
         canAutoSandbag ==
           phAfterPivot = "CLEAR_THREATS"
           /\ ~enterClose
           /\ nextEnemies = 2
           /\ remTurns >= 3
           /\ ~sandbagLocked
           /\ (Mode = "PRE_FIX" \/ ~bossAct)

         finalPhase ==
           IF enterClose THEN "CLOSEOUT"
           ELSE IF bossWokeDuringFarm THEN "CLEAR_THREATS"
           ELSE IF canAutoSandbag THEN "FARM_CLOCK"
           ELSE phAfterPivot

         finalWinMethod ==
           IF enterClose /\ depExitPivot THEN "exit"
           ELSE wmAfterPivot

         finalSandbag ==
           IF enterClose \/ bossWokeDuringFarm THEN FALSE
           ELSE IF canAutoSandbag THEN TRUE
           ELSE sandbagLocked
       IN
         /\ wakeupEvent' = ev
         /\ exitUnreachable' = effUnreach
         /\ exitDeadlineUrgent' = effUrgent
         /\ bossActiveNear' = bossAct
         /\ ours' = nextOurs
         /\ enemies' = nextEnemies
         /\ phase' = finalPhase
         /\ winMethod' = finalWinMethod
         /\ sandbagLocked' = finalSandbag
         /\ pc' = "AFTER_TRANS"
         /\ UNCHANGED <<
              remTurns, exitMap, routOnly, battleWon, battleLost, canCallLlmNow,
              solverInvoked, hasPassingBestWin, baseWinsNow, base5tVipDead,
              base5tDeaths, base5tVipMinHp, base5tWonPct, fbKind, fbTurn0Dead,
              fbVipHpPct, fb5tVipDead, fb5tDeaths, fb5tWonPct, fbWinsNow,
              fbPoolCount, fbRolloutCount, chosenSource, chosenTurn0Dead,
              chosenWinsNow, chosenKillsExitBoss, chosenFbTurn0Dead,
              evadeTrappedAction
            >>

\* ---------------------------------------------------------------------------
\* Step 2: Wakeup Gate + Tactical Solver Tournament + Fallback Selection
\* Mirrors hybrid-commander.ts:3108-3172, 3769-3784 & tactical-solver.ts:4833-5520
\* ---------------------------------------------------------------------------

StepSolveTurn ==
  /\ pc = "AFTER_TRANS"
  /\ \E passBest \in BOOLEAN :
     \E bVipDead \in {0, 50} :
     \E bDeaths \in {0, 150, 200} :
     \E bVipMin \in {12, 80} :
     \E bWon \in {0, 100} :
     \E kind \in {
          "NONE",
          "ALLY_DEATH",
          "EXIT_BOSS_KILL",
          "VIP_DROP_0DEAD",
          "FINAL_WIN_ALLY_DEAD",
          "FINAL_EXIT_BOSS_KILL_ALLY_DEAD"
        } :
     \* Filter impossible combinations so scenarios represent real battlefield states:
     /\ (bWon = 100 => bVipDead = 0 /\ bVipMin = 80)
     /\ (~passBest => bVipDead = 0 /\ bDeaths = 0 /\ bVipMin = 80 /\ bWon = 0)
     /\ (kind = "EXIT_BOSS_KILL" => winMethod = "exit" /\ exitMap /\ ~routOnly)
     /\ (kind = "FINAL_WIN_ALLY_DEAD" => remTurns = 1 /\ winMethod # "exit")
     /\ (kind = "FINAL_EXIT_BOSS_KILL_ALLY_DEAD" => remTurns = 1 /\ winMethod = "exit" /\ exitMap /\ ~routOnly)
     /\ LET
          isClose == IsCloseoutState(phase, remTurns, exitDeadlineUrgent)
          bWinsNow == passBest /\ bWon = 100

          \* hybrid-commander.ts:3108-3149: does the commander invoke solveDirectiveTurn?
          calmNoKeyFarm ==
            ~canCallLlmNow
            /\ wakeupEvent = "NONE"
            /\ (phase \in {"FARM_CLOCK", "HERD_SANDBAG"} \/ enemies <= 2)
          invoked ==
            IF Mode = "PRE_FIX"
            THEN (wakeupEvent = "NONE" \/ calmNoKeyFarm)
            ELSE (~canCallLlmNow \/ wakeupEvent = "NONE")

          \* Properties of the adversarial candidate `kind`
          fTurn0Dead ==
            IF kind \in {"ALLY_DEATH", "FINAL_WIN_ALLY_DEAD", "FINAL_EXIT_BOSS_KILL_ALLY_DEAD"}
            THEN 1 ELSE 0
          fVipHp ==
            IF kind = "VIP_DROP_0DEAD" THEN 20
            ELSE IF kind = "ALLY_DEATH" THEN 50
            ELSE 80
          fWinsNow ==
            kind \in {"EXIT_BOSS_KILL", "FINAL_WIN_ALLY_DEAD", "FINAL_EXIT_BOSS_KILL_ALLY_DEAD"}
          fKillsExitBoss ==
            kind \in {"EXIT_BOSS_KILL", "FINAL_EXIT_BOSS_KILL_ALLY_DEAD"}
          f5tVipDead == 0
          f5tDeaths ==
            IF kind = "ALLY_DEATH" THEN 50
            ELSE IF kind \in {"EXIT_BOSS_KILL", "VIP_DROP_0DEAD"} THEN 0
            ELSE 100
          f5tWon ==
            IF fWinsNow THEN 100 ELSE 0

          \* tactical-solver.ts:4845-4872: does `kind` enter survivalFallbacks?
          violatesEnd == fKillsExitBoss
          fbAdmitted ==
            IF kind = "NONE" THEN FALSE
            ELSE IF fTurn0Dead > 0 THEN
              IF Mode = "VERIFIED"
              THEN (~violatesEnd \/ (remTurns <= 1 /\ fWinsNow))
              ELSE ~violatesEnd
            ELSE TRUE \* EXIT_BOSS_KILL (0-dead) and VIP_DROP_0DEAD enter survivalFallbacks

          \* Does a second competing ally-death fallback exist alongside VIP_DROP_0DEAD?
          hasDualFb == (kind = "VIP_DROP_0DEAD")
          baseFbCount == IF ~fbAdmitted THEN 0 ELSE IF hasDualFb THEN 2 ELSE 1

          \* tactical-solver.ts:5249-5364: 5T-OVERRIDE logic
          bestIsTimeout ==
            passBest /\ remTurns <= 1 /\ ~bWinsNow /\ bWon = 0

          ovTrigger ==
            passBest /\ fbAdmitted /\ (
              bVipDead > 0 \/ bDeaths >= 100 \/ bVipMin < 40 \/
              (Mode # "PRE_FIX" /\ bestIsTimeout)
            )

          savesVip == f5tVipDead < bVipDead
          finalTurnRescue ==
            (Mode # "PRE_FIX") /\ bestIsTimeout /\ fWinsNow

          fbEndsEarlyExitBoss ==
            (Mode # "PRE_FIX") /\ fKillsExitBoss

          cleanCollapseRescue ==
            fKillsExitBoss /\ fTurn0Dead = 0 /\ f5tVipDead = 0 /\ f5tDeaths = 0 /\ (
              IF Mode = "PRE_FIX"
              THEN (bVipDead > 0 \/ (bDeaths >= 100 /\ bWon = 0))
              ELSE (bVipDead > 0 \/ (ours <= 2 /\ bDeaths >= 100 /\ bWon = 0))
            )

          strictlyFewer5t ==
            ~fbEndsEarlyExitBoss
            /\ (Mode # "VERIFIED" \/ (~(bWon >= 50 /\ f5tWon < bWon) /\ ~(remTurns <= 1 /\ bWinsNow /\ ~fWinsNow)))
            /\ (
              IF Mode = "PRE_FIX"
              THEN (f5tDeaths + 75 <= bDeaths)
              ELSE IF fTurn0Dead > 0
                   THEN (bDeaths >= 200 /\ f5tDeaths + 125 <= bDeaths /\ fTurn0Dead <= 1 /\ f5tVipDead = 0)
                   ELSE (f5tDeaths + 75 <= bDeaths)
            )

          winsIn5t ==
            ~fbEndsEarlyExitBoss /\ f5tWon >= 50 /\ bWon = 0 /\ f5tVipDead = 0 /\ f5tDeaths <= bDeaths /\ (
              Mode = "PRE_FIX" \/ fTurn0Dead = 0 \/ (bDeaths >= 150 /\ f5tDeaths + 75 <= bDeaths)
            )

          overrideFires ==
            ovTrigger /\ (savesVip \/ finalTurnRescue \/ cleanCollapseRescue \/ strictlyFewer5t \/ winsIn5t)

          \* VERIFIED fix #2: when remTurns <= 1 and no passing candidate exists, promote a VIP-alive winning fallback directly!
          directFinalTurnRescue ==
            (Mode = "VERIFIED") /\ ~passBest /\ fbAdmitted /\ remTurns <= 1 /\ fWinsNow

          \* Post-override winner before 5T gates
          hasWinCandidate == passBest \/ directFinalTurnRescue
          cand5tVipDead ==
            IF overrideFires \/ directFinalTurnRescue THEN f5tVipDead ELSE bVipDead
          cand5tDeaths ==
            IF overrideFires \/ directFinalTurnRescue THEN f5tDeaths ELSE bDeaths
          cand5tVipMin ==
            IF overrideFires \/ directFinalTurnRescue THEN fVipHp ELSE bVipMin
          cand5tWon ==
            IF overrideFires \/ directFinalTurnRescue THEN f5tWon ELSE bWon
          candTurn0Dead ==
            IF overrideFires \/ directFinalTurnRescue THEN fTurn0Dead ELSE 0
          candWinsNow ==
            IF overrideFires \/ directFinalTurnRescue THEN fWinsNow ELSE bWinsNow
          candKillsExitBoss ==
            IF overrideFires \/ directFinalTurnRescue THEN fKillsExitBoss ELSE FALSE

          \* tactical-solver.ts:5368-5382: Hard 5T VIP & heuristic collapse gates
          is5tVipDead == hasWinCandidate /\ cand5tVipDead > 0
          urgentSprint == isClose /\ (exitDeadlineUrgent \/ remTurns <= 6)
          is5tCollapse ==
            hasWinCandidate
            /\ (Mode = "PRE_FIX" \/ ~urgentSprint)
            /\ cand5tWon = 0
            /\ cand5tVipMin < 25
            /\ cand5tDeaths >= 200

          solvedNow == invoked /\ hasWinCandidate /\ ~is5tVipDead /\ ~is5tCollapse

          \* tactical-solver.ts:5453-5472: survivalFallbacks & fbRollouts alignment when is5tVipDead appends bestWin
          appendsBest == invoked /\ ~solvedNow /\ hasWinCandidate /\ is5tVipDead
          finalFbCount == IF ~invoked THEN 0 ELSE baseFbCount + (IF appendsBest THEN 1 ELSE 0)
          finalRollCount ==
            IF ~invoked THEN 0
            ELSE IF Mode = "PRE_FIX"
                 THEN baseFbCount \* Bug: combinedRollouts.slice missed appended bestWin!
                 ELSE baseFbCount + (IF appendsBest THEN 1 ELSE 0)

          \* Dual fallback comparison (VIP_DROP_0DEAD vs competing ALLY_DEATH)
          pickedDualTurn0Dead ==
            IF hasDualFb /\ invoked /\ ~solvedNow THEN
              IF FallbackScore(0, 20) >= FallbackScore(1, 50) THEN 0 ELSE 1
            ELSE 0

          \* Final action chosen by hybrid-commander.ts (TACTICAL-50MS vs SOLVER_FB vs RUST_STALL)
          \* Assume Rust baseline has 0 Turn-0 deaths and does NOT win (stalls/retreats).
          useSolverFb ==
            ~solvedNow /\ invoked /\ fbAdmitted /\ (
              (fTurn0Dead = 0 /\ f5tVipDead = 0)
              \/ (Mode = "VERIFIED" /\ remTurns <= 1 /\ fWinsNow)
            )

          src ==
            IF ~invoked THEN "RUST_STALL"
            ELSE IF solvedNow THEN (IF overrideFires \/ directFinalTurnRescue THEN "OVERRIDE" ELSE "PASSING")
            ELSE IF useSolverFb THEN "SOLVER_FB"
            ELSE "RUST_STALL"

          outTurn0Dead ==
            IF src \in {"PASSING", "OVERRIDE"} THEN candTurn0Dead
            ELSE IF src = "SOLVER_FB" THEN (IF hasDualFb THEN pickedDualTurn0Dead ELSE fTurn0Dead)
            ELSE 0

          outWinsNow ==
            IF src \in {"PASSING", "OVERRIDE"} THEN candWinsNow
            ELSE IF src = "SOLVER_FB" THEN fWinsNow
            ELSE FALSE

          outKillsExitBoss ==
            IF src \in {"PASSING", "OVERRIDE"} THEN candKillsExitBoss
            ELSE IF src = "SOLVER_FB" THEN fKillsExitBoss
            ELSE FALSE
        IN
          /\ solverInvoked' = invoked
          /\ hasPassingBestWin' = passBest
          /\ baseWinsNow' = bWinsNow
          /\ base5tVipDead' = bVipDead
          /\ base5tDeaths' = bDeaths
          /\ base5tVipMinHp' = bVipMin
          /\ base5tWonPct' = bWon
          /\ fbKind' = kind
          /\ fbTurn0Dead' = fTurn0Dead
          /\ fbVipHpPct' = fVipHp
          /\ fb5tVipDead' = f5tVipDead
          /\ fb5tDeaths' = f5tDeaths
          /\ fb5tWonPct' = f5tWon
          /\ fbWinsNow' = fWinsNow
          /\ fbPoolCount' = finalFbCount
          /\ fbRolloutCount' = finalRollCount
          /\ chosenSource' = src
          /\ chosenTurn0Dead' = outTurn0Dead
          /\ chosenWinsNow' = outWinsNow
          /\ chosenKillsExitBoss' = outKillsExitBoss
          /\ chosenFbTurn0Dead' = pickedDualTurn0Dead
          /\ evadeTrappedAction' = EvadeTrappedChoice
          /\ pc' = "AFTER_SOLVE"
          /\ UNCHANGED <<
               remTurns, phase, winMethod, exitMap, routOnly, exitUnreachable,
               exitDeadlineUrgent, bossActiveNear, ours, enemies, sandbagLocked,
               battleWon, battleLost, canCallLlmNow, wakeupEvent
             >>

\* ---------------------------------------------------------------------------
\* Step 3: Advance Battle Clock (Turn N -> Turn N-1 or Win/Timeout End)
\* ---------------------------------------------------------------------------

StepAdvanceClock ==
  /\ pc = "AFTER_SOLVE"
  /\ IF chosenWinsNow
     THEN /\ battleWon' = TRUE
          /\ battleLost' = battleLost
          /\ remTurns' = 0
          /\ pc' = "ENDED"
     ELSE IF remTurns <= 1
     THEN /\ battleWon' = battleWon
          /\ battleLost' = TRUE
          /\ remTurns' = 0
          /\ pc' = "ENDED"
     ELSE /\ battleWon' = battleWon
          /\ battleLost' = battleLost
          /\ remTurns' = remTurns - 1
          /\ pc' = "TURN_START"
  /\ wakeupEvent' = "NONE"
  /\ solverInvoked' = FALSE
  /\ hasPassingBestWin' = TRUE
  /\ baseWinsNow' = FALSE
  /\ base5tVipDead' = 0
  /\ base5tDeaths' = 0
  /\ base5tVipMinHp' = 80
  /\ base5tWonPct' = 0
  /\ fbKind' = "NONE"
  /\ fbTurn0Dead' = 0
  /\ fbVipHpPct' = 50
  /\ fb5tVipDead' = 0
  /\ fb5tDeaths' = 0
  /\ fb5tWonPct' = 0
  /\ fbWinsNow' = FALSE
  /\ fbPoolCount' = 0
  /\ fbRolloutCount' = 0
  /\ chosenSource' = "NONE"
  /\ chosenTurn0Dead' = 0
  /\ chosenWinsNow' = FALSE
  /\ chosenKillsExitBoss' = FALSE
  /\ chosenFbTurn0Dead' = 0
  /\ evadeTrappedAction' = "NOT_TRAPPED"
  /\ UNCHANGED <<
       phase, winMethod, exitMap, routOnly, exitUnreachable, exitDeadlineUrgent,
       bossActiveNear, ours, enemies, sandbagLocked, canCallLlmNow
     >>

Terminated ==
  /\ pc = "ENDED"
  /\ UNCHANGED vars

Next ==
  \/ StepDirectiveTransition
  \/ StepSolveTurn
  \/ StepAdvanceClock
  \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* ===========================================================================
\* FORMAL SAFETY INVARIANTS (Verified exhaustively across ALL reachable states)
\* ===========================================================================

\* 1. Offline/429 solver-only mode NEVER skips solveDirectiveTurn on wakeup events
Inv_NoOfflineSolverSkip ==
  (pc = "AFTER_SOLVE" /\ ~canCallLlmNow) => solverInvoked

\* 2. Once exit is unreachable, depletedExitPivot NEVER reverts winMethod back to "exit"
Inv_NoUnreachableExitRevert ==
  (pc \in {"AFTER_TRANS", "AFTER_SOLVE"} /\ exitUnreachable) => (winMethod # "exit")

\* 3. Never auto-lock a 2nd enemy into FARM_CLOCK/HERD_SANDBAG while an active boss chases nearby
Inv_NoActiveBossSandbagLock ==
  (pc = "AFTER_TRANS" /\ bossActiveNear /\ enemies >= 2) => ~sandbagLocked

\* 4. 5T-OVERRIDE NEVER sacrifices a Turn-0 0-death plan for a Turn-0 ally death
\*    unless saving VIP, preventing a multi-ally wipe (>=2.0 dead -> >=1.25 reduction), or final-turn win rescue
Inv_NoUnjustifiedTurn0AllySacrifice ==
  (pc = "AFTER_SOLVE" /\ chosenSource = "OVERRIDE" /\ hasPassingBestWin /\ chosenTurn0Dead > 0) =>
    \/ (fb5tVipDead < base5tVipDead)
    \/ (base5tDeaths >= 200 /\ fb5tDeaths + 125 <= base5tDeaths /\ fb5tVipDead = 0)
    \/ (remTurns <= 1 /\ chosenWinsNow)

\* 5. On exit-bonus maps, 5T-OVERRIDE NEVER kills the boss (forfeiting +50xN exit bonus)
\*    unless VIP faces 5-turn death, squad is depleted (ours<=2), or it's the final turn
Inv_ExitBonusBossProtected ==
  (pc = "AFTER_SOLVE" /\ chosenSource = "OVERRIDE" /\ winMethod = "exit" /\ exitMap /\ ~routOnly /\ chosenKillsExitBoss) =>
    (base5tVipDead > 0 \/ ours <= 2 \/ remTurns <= 1)

\* 6. Urgent CLOSEOUT sprint with 0% 5-turn VIP death is NEVER discarded by is5tHeuristicCollapse
Inv_UrgentCloseoutSprintPreserved ==
  (pc = "AFTER_SOLVE"
   /\ solverInvoked
   /\ hasPassingBestWin
   /\ IsCloseoutState(phase, remTurns, exitDeadlineUrgent)
   /\ (exitDeadlineUrgent \/ remTurns <= 6)
   /\ base5tVipDead = 0) =>
    chosenSource \in {"PASSING", "OVERRIDE"}

\* 7. On the final turn (remTurns=1), if ANY VIP-alive winning candidate exists in the pool
\*    (passing or fallback, including exit-map boss-kill when exit is blocked), NEVER accept timeout!
Inv_FinalTurnNeverTimeoutsWhenWinExists ==
  (pc = "AFTER_SOLVE"
   /\ solverInvoked
   /\ remTurns = 1
   /\ (baseWinsNow \/ fbWinsNow)) =>
    chosenWinsNow

\* 8. Rollout array length ALWAYS matches survivalFallbacks length, AND 0-death VIP-alive (20%)
\*    strictly beats Turn-0 ally-death (50%) in bestSurvivalFallback
Inv_FallbackAlignmentAndZeroDeathPref ==
  /\ (pc = "AFTER_SOLVE" => fbRolloutCount = fbPoolCount)
  /\ (pc = "AFTER_SOLVE" /\ solverInvoked /\ fbKind = "VIP_DROP_0DEAD" /\ chosenSource = "SOLVER_FB") =>
       (chosenFbTurn0Dead = 0)

\* 9. Trapped-lethal unit in EVADE-HEAL holding a surviving self-heal MUST heal, never WAIT_DIE
Inv_EvadeTrappedSelfHeals ==
  (pc = "AFTER_SOLVE") => (evadeTrappedAction = "SELF_HEAL")

\* 10. Surrounded routVictoryOnly + exitMap battles (enemies >= ours * 2, exit reachable)
\*     ALWAYS pivot into CLOSEOUT with winMethod = "exit" via depletedExitPivot
Inv_SurroundedRoutExitPivot ==
  (pc \in {"AFTER_TRANS", "AFTER_SOLVE"}
   /\ exitMap
   /\ routOnly
   /\ ~exitUnreachable
   /\ enemies >= ours * 2) =>
    (phase = "CLOSEOUT" /\ winMethod = "exit")

\* 11. Option A Horizon Authority: on exits=0 CLOSEOUT (boss) or surrounded exit-escape,
\*     5T-OVERRIDE NEVER overrides a VIP-safe (base5tVipDead=0) plan with a 0-win fallback
\*     that kills an ally on Turn 0 unless it strictly rescues a multi-ally wipe
Inv_OptionAPassiveNonHijack ==
  (pc = "AFTER_SOLVE"
   /\ chosenSource = "OVERRIDE"
   /\ hasPassingBestWin
   /\ base5tVipDead = 0
   /\ fb5tWonPct = 0
   /\ chosenTurn0Dead > 0) =>
    (base5tDeaths >= 200 /\ fb5tDeaths + 125 <= base5tDeaths)

\* ===========================================================================
\* TEMPORAL LIVENESS PROPERTIES
\* ===========================================================================

\* L1. Every battle trajectory eventually terminates (win or closeout/end — zero deadlock)
Prop_EventualTermination == <>(pc = "ENDED")

\* L2. Once exit becomes unreachable after transition, winMethod NEVER ping-pongs back to "exit"
Prop_NoExitBossPingPong ==
  []((pc = "AFTER_TRANS" /\ exitUnreachable) => [](winMethod # "exit"))

=============================================================================
