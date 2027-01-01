---------------------------- MODULE BattleEngine ----------------------------
(*
 * Formal TLA+ Specification of Sangokushi Eiketsuden (삼국지 영걸전) MAIN.EXE
 * Battle Turn State Machine & Differential Parity Model (DOSBox vs Simulators).
 *
 * Grounded directly in x86 disassembly of MAIN.EXE:
 *   - 1cb6:4b52  battle() main loop (turnLimit, weather, turn events, turn())
 *   - 1cb6:3db2  turn()  (clear Moved|Acted 0..44, regen 0..14, 3d6c, 44de, 3f32)
 *   - 1cb6:44de  playerPhase()  (1cb6:458b..45a8: ALWAYS runs tryCure 0..14, even in 자동전투!)
 *   - 1cb6:3f32  computerPhases() (pass 0: player AI / aiblob v3; pass 1: regen+tryCure 15..44 + enemy AI)
 *   - 1cb6:ce50  aiUnit() (skip status!=2, Acted, Confused -> direct_exec -> c3f4/cd4a/b2d6 -> d0b6)
 *   - 1cb6:e91a  fight()  (kind 1 phys, kind 2 tactic, kind 3 tactic book -> setMorale -> mustLeave -> 8504)
 *   - 1cb6:7cc8  regenerate() (ALWAYS draws 2 RNG calls per slot even when empty; Band MP aura hits ANY adjacent unit!)
 *   - 1cb6:8130  tryCure() (if Confused /\ Field: rand(100) < (lead+morale)/3 -> clear Confused)
 *
 * Mode parameter selects what we model-check:
 *   "DOSBOX"       -> Pure MAIN.EXE + aiblob.asm safety & liveness verification
 *   "DIFF_CURE"    -> Dual lockstep: MAIN.EXE vs scene.ts (autoPlay early-return before tryCure)
 *   "DIFF_BOOK"    -> Dual lockstep: MAIN.EXE vs combat.ts/combat.rs (useTacticBookItem skips setMorale)
 *   "DIFF_BAND"    -> Dual lockstep: MAIN.EXE vs rust/planner/sim.rs (Band MP aura side filter)
 *   "DIFF_RNG"     -> Dual lockstep: MAIN.EXE vs planner/context.ts & rust sim.rs (empty slot regen RNG skip)
 *)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Mode,         \* "DOSBOX" | "DIFF_CURE" | "DIFF_BOOK" | "DIFF_BAND" | "DIFF_RNG"
  MaxTurn,      \* e.g. 2 or 3 for exhaustive TLC search
  MaxHp,        \* scaled HP cap, e.g. 3
  MaxMp         \* scaled MP cap, e.g. 3

\* Compact faithful unit universe:
\*   p0 = Player Leader (유비, slot 0, Band-capable or Fighter)
\*   p1 = Player Ally   (관우/군악대, slot 1)
\*   e0 = Enemy Boss    (화웅/조잠, slot 15)
\*   e1 = Enemy Reserve/Dead slot (slot 16) to exercise empty-slot RNG & adjacency
PlayerSlots == {0, 1}
EnemySlots  == {2, 3}
AllSlots    == PlayerSlots \union EnemySlots
Tiles       == {0, 1, 2, 3}  \* 1D chain 0-1-2-3; tile 0 = FORT (recovery), tiles 1..3 = PLAIN

Adjacent(t1, t2) == (t1 + 1 = t2) \/ (t2 + 1 = t1)
Side(s) == IF s \in PlayerSlots THEN "P" ELSE "E"

VARIABLES
  turn,
  phase,        \* "TURN_START" | "PLAYER_CURE" | "PASS0" | "ENEMY_PREP" | "PASS1" | "TURN_END" | "DONE"
  result,       \* "RUNNING" | "WIN" | "LOSS"
  dosUnits,     \* [AllSlots -> Record] exact MAIN.EXE unit state
  simUnits,     \* [AllSlots -> Record] simulator unit state (for DIFF_* modes)
  dosRngDraws,  \* exact count of RNG draws in MAIN.EXE
  simRngDraws,  \* exact count of RNG draws in Simulator
  actedThisTurn \* set of slots that acted in current turn (for NoDoubleAct)

vars == <<turn, phase, result, dosUnits, simUnits, dosRngDraws, simRngDraws, actedThisTurn>>

UnitRecord == [
  status   : {"FIELD", "RETREATED", "EMPTY"},
  pos      : Tiles,
  hp       : 0..MaxHp,
  mp       : 0..MaxMp,
  morale   : 0..3,          \* scaled: 0=0, 1=<30 (confusion zone), 2=50, 3=100
  confused : BOOLEAN,
  acted    : BOOLEAN,
  moved    : BOOLEAN,
  isBand   : BOOLEAN,
  books    : 0..1,          \* offensive tactic book count (0x22..0x2a)
  heals    : 0..1           \* healing item count (0x1e..0x20)
]

MustLeave(u) == u.status = "FIELD" /\ (u.hp = 0 \/ (u.confused /\ u.morale = 0))

\* UnitLeaves (1cb6:8504)
ApplyLeave(us, s) ==
  IF MustLeave(us[s])
  THEN [us EXCEPT ![s].status = "RETREATED"]
  ELSE us

\* VictoryCheck (1cb6:4abc)
ComputeResult(us) ==
  IF us[0].status # "FIELD" THEN "LOSS"
  ELSE IF \A e \in EnemySlots : us[e].status # "FIELD" THEN "WIN"
  ELSE "RUNNING"

\* setMorale (1cb6:898c): dropping into <30 (morale <= 1) rolls confusion (1 RNG draw)
SetMoraleDos(u, newM, confRoll) ==
  LET clamped == IF newM < 0 THEN 0 ELSE IF newM > 3 THEN 3 ELSE newM
      dropped == clamped < u.morale
      confZone == dropped /\ clamped <= 1
  IN [
    unit |-> [u EXCEPT !.morale = clamped,
                       !.confused = IF confZone /\ confRoll THEN TRUE ELSE @],
    draws |-> IF confZone THEN 1 ELSE 0
  ]

\* Simulator's buggy useTacticBookItem (combat.ts:448 / rust/src/engine/combat.rs:528):
\* writes morale directly WITHOUT setMorale -> 0 RNG draws, NEVER inflicts confusion!
SetMoraleBookBug(u, newM) ==
  LET clamped == IF newM < 0 THEN 0 ELSE IF newM > 3 THEN 3 ELSE newM
  IN [unit |-> [u EXCEPT !.morale = clamped], draws |-> 0]

\* Occupied tiles on field
Occupied(us) == {us[s].pos : s \in {k \in AllSlots : us[k].status = "FIELD"}}

\* Initial state tailored by Mode (keeps state space crisp & exhaustive)
Init ==
  /\ turn = 0
  /\ phase = "TURN_START"
  /\ result = "RUNNING"
  /\ dosRngDraws = 0
  /\ simRngDraws = 0
  /\ actedThisTurn = {}
  /\ LET baseUnits == [s \in AllSlots |->
       CASE s = 0 -> [status |-> "FIELD", pos |-> 0, hp |-> MaxHp, mp |-> 1, morale |-> 2,
                      confused |-> (Mode = "DIFF_CURE"), acted |-> FALSE, moved |-> FALSE,
                      isBand |-> FALSE, books |-> 1, heals |-> 1]
         [] s = 1 -> [status |-> "FIELD", pos |-> 1, hp |-> MaxHp, mp |-> 1, morale |-> 2,
                      confused |-> FALSE, acted |-> FALSE, moved |-> FALSE,
                      isBand |-> (Mode \in {"DOSBOX", "DIFF_BAND"}), books |-> 0, heals |-> 0]
         [] s = 2 -> [status |-> "FIELD", pos |-> 2, hp |-> MaxHp, mp |-> 0, morale |-> 2,
                      confused |-> FALSE, acted |-> FALSE, moved |-> FALSE,
                      isBand |-> FALSE, books |-> 0, heals |-> 0]
         [] s = 3 -> [status |-> IF Mode = "DIFF_RNG" THEN "EMPTY" ELSE "FIELD",
                      pos |-> 3, hp |-> 2, mp |-> 1, morale |-> 2,
                      confused |-> FALSE, acted |-> FALSE, moved |-> FALSE,
                      isBand |-> FALSE, books |-> 0, heals |-> 0]
     ]
     IN /\ dosUnits = baseUnits
        /\ simUnits = baseUnits

\* ---------------------------------------------------------------------------
\* Step 1: 1cb6:3db2 Turn Start (clear Moved|Acted on ALL slots; regen 0..14)
\*   - MAIN.EXE calls 7cc8(slot) for EVERY slot in 0..14 (2 RNG draws even if EMPTY!)
\*   - Band MP aura (1cb6:7e30..7e76): adds MP to ANY adjacent unit (NO side check!)
\*   - rust/src/planner/sim.rs:148: adds MP ONLY if side_of(neighbor) == player_side!
\*   - context.ts:775 & rust sim.rs:120: skip EMPTY slots (0 RNG draws)!
\* ---------------------------------------------------------------------------
ApplyBandMp(us, bandSlot, checkSide) ==
  IF us[bandSlot].status = "FIELD" /\ us[bandSlot].isBand
  THEN [s \in AllSlots |->
          IF us[s].status = "FIELD"
             /\ Adjacent(us[bandSlot].pos, us[s].pos)
             /\ (~checkSide \/ Side(s) = Side(bandSlot))
          THEN [us[s] EXCEPT !.mp = IF @ + 1 > MaxMp THEN MaxMp ELSE @ + 1]
          ELSE us[s]]
  ELSE us

ApplyRegenSide(us, slots, checkBandSide) ==
  LET cleared == [s \in AllSlots |->
        IF s \in AllSlots THEN [us[s] EXCEPT !.acted = FALSE, !.moved = FALSE] ELSE us[s]]
      healed == [s \in AllSlots |->
        IF s \in slots /\ cleared[s].status = "FIELD" /\ cleared[s].pos = 0
        THEN [cleared[s] EXCEPT !.hp = IF @ + 1 > MaxHp THEN MaxHp ELSE @ + 1]
        ELSE cleared[s]]
      \* Apply Band MP aura for slot 1 if in slots
      withBand == IF 1 \in slots THEN ApplyBandMp(healed, 1, checkBandSide) ELSE healed
  IN withBand

StepTurnStart ==
  /\ result = "RUNNING"
  /\ phase = "TURN_START"
  /\ IF turn >= MaxTurn
     THEN /\ result' = "LOSS"
          /\ phase' = "DONE"
          /\ UNCHANGED <<turn, dosUnits, simUnits, dosRngDraws, simRngDraws, actedThisTurn>>
     ELSE /\ dosUnits' = ApplyRegenSide(dosUnits, PlayerSlots, FALSE)
          /\ simUnits' = ApplyRegenSide(simUnits, PlayerSlots, Mode = "DIFF_BAND")
          \* 7cc8 ALWAYS draws 2 RNG values per slot in PlayerSlots (even if EMPTY!)
          /\ dosRngDraws' = dosRngDraws + 2 * Cardinality(PlayerSlots)
          /\ simRngDraws' = simRngDraws + 2 * (IF Mode = "DIFF_RNG"
                                               THEN Cardinality({s \in PlayerSlots : simUnits[s].status = "FIELD"})
                                               ELSE Cardinality(PlayerSlots))
          /\ actedThisTurn' = {}
          /\ phase' = "PLAYER_CURE"
          /\ UNCHANGED <<turn, result>>

\* ---------------------------------------------------------------------------
\* Step 2: 1cb6:44de playerPhase -> 1cb6:458b..45a8 tryCure on slots 0..14!
\*   - MAIN.EXE ALWAYS executes tryCure(0..14) even in 자동전투 (0 mode-7 units)!
\*   - scene.ts:440 returns early (`if (!any) return;`), SKIPPING tryCure in autoPlay!
\* ---------------------------------------------------------------------------
StepPlayerCure ==
  /\ result = "RUNNING"
  /\ phase = "PLAYER_CURE"
  /\ \E cureSucceeds \in BOOLEAN :
     LET dosConf == {s \in PlayerSlots : dosUnits[s].status = "FIELD" /\ dosUnits[s].confused}
         simConf == {s \in PlayerSlots : simUnits[s].status = "FIELD" /\ simUnits[s].confused}
     IN /\ dosUnits' = [s \in AllSlots |->
             IF s \in dosConf /\ cureSucceeds
             THEN [dosUnits[s] EXCEPT !.confused = FALSE]
             ELSE dosUnits[s]]
        /\ dosRngDraws' = dosRngDraws + Cardinality(dosConf)
        /\ IF Mode = "DIFF_CURE"
           THEN /\ simUnits' = simUnits      \* BUG in scene.ts:440!
                /\ simRngDraws' = simRngDraws
           ELSE /\ simUnits' = [s \in AllSlots |->
                   IF s \in simConf /\ cureSucceeds
                   THEN [simUnits[s] EXCEPT !.confused = FALSE]
                   ELSE simUnits[s]]
                /\ simRngDraws' = simRngDraws + Cardinality(simConf)
        /\ phase' = "PASS0"
        /\ UNCHANGED <<turn, result, actedThisTurn>>

\* ---------------------------------------------------------------------------
\* Step 3: 1cb6:3f32 Pass 0 (Player Direct Actions via aiblob.asm v3 / direct.ts)
\*   Nondeterministically picks any unacted, non-confused FIELD player unit
\*   and executes: WAIT, MOVE, ATTACK, USE_HEAL, USE_TACTIC_BOOK, or PASS_ITEM.
\* ---------------------------------------------------------------------------
CanActPlayer(us, s) ==
  s \in PlayerSlots /\ us[s].status = "FIELD" /\ ~us[s].acted /\ ~us[s].confused

PlayerWaitOrMove(s, dst) ==
  /\ CanActPlayer(dosUnits, s)
  /\ (dst = dosUnits[s].pos \/ dst \notin Occupied(dosUnits))
  /\ LET mv == (dst # dosUnits[s].pos)
         upd(us) == [us EXCEPT ![s].pos = dst,
                               ![s].moved = (@ \/ mv),
                               ![s].acted = TRUE]
     IN /\ dosUnits' = upd(dosUnits)
        /\ simUnits' = upd(simUnits)
        /\ actedThisTurn' = actedThisTurn \union {s}
        /\ UNCHANGED <<turn, phase, result, dosRngDraws, simRngDraws>>

PlayerAttack(s, e) ==
  /\ CanActPlayer(dosUnits, s)
  /\ e \in EnemySlots /\ dosUnits[e].status = "FIELD"
  /\ Adjacent(dosUnits[s].pos, dosUnits[e].pos)
  /\ \E confRoll \in BOOLEAN :
     LET doHit(us) ==
           LET newHp == IF us[e].hp > 0 THEN us[e].hp - 1 ELSE 0
               uE1 == [us[e] EXCEPT !.hp = newHp]
               sm == IF newHp > 0 THEN SetMoraleDos(uE1, uE1.morale - 1, confRoll)
                     ELSE [unit |-> uE1, draws |-> 0]
               us1 == [us EXCEPT ![s].acted = TRUE, ![e] = sm.unit]
           IN [units |-> ApplyLeave(us1, e), draws |-> sm.draws]
         dRes == doHit(dosUnits)
         sRes == doHit(simUnits)
     IN /\ dosUnits' = dRes.units
        /\ simUnits' = sRes.units
        /\ dosRngDraws' = dosRngDraws + dRes.draws
        /\ simRngDraws' = simRngDraws + sRes.draws
        /\ actedThisTurn' = actedThisTurn \union {s}
        /\ result' = ComputeResult(dRes.units)
        /\ phase' = IF ComputeResult(dRes.units) # "RUNNING" THEN "DONE" ELSE phase
        /\ UNCHANGED <<turn>>

PlayerUseHeal(s, ally) ==
  /\ CanActPlayer(dosUnits, s)
  /\ dosUnits[s].heals > 0
  /\ ally \in PlayerSlots /\ dosUnits[ally].status = "FIELD"
  /\ (ally = s \/ Adjacent(dosUnits[s].pos, dosUnits[ally].pos))
  /\ dosUnits[ally].hp < MaxHp
  /\ LET doHeal(us) ==
           [us EXCEPT ![s].heals = @ - 1,
                      ![s].acted = TRUE,
                      ![ally].hp = IF @ + 1 > MaxHp THEN MaxHp ELSE @ + 1]
     IN /\ dosUnits' = doHeal(dosUnits)
        /\ simUnits' = doHeal(simUnits)
        /\ dosRngDraws' = dosRngDraws + 1
        /\ simRngDraws' = simRngDraws + 1
        /\ actedThisTurn' = actedThisTurn \union {s}
        /\ UNCHANGED <<turn, phase, result>>

PlayerUseTacticBook(s, e) ==
  /\ CanActPlayer(dosUnits, s)
  /\ dosUnits[s].books > 0
  /\ e \in EnemySlots /\ dosUnits[e].status = "FIELD"
  /\ \E confRoll \in BOOLEAN :
     LET \* MAIN.EXE 1cb6:e91a (kind=3) -> 1cb6:ecc0 calls setMorale!
         dNewHp == IF dosUnits[e].hp > 0 THEN dosUnits[e].hp - 1 ELSE 0
         dE1 == [dosUnits[e] EXCEPT !.hp = dNewHp]
         dSm == IF dNewHp > 0 THEN SetMoraleDos(dE1, dE1.morale - 1, confRoll)
                ELSE [unit |-> dE1, draws |-> 0]
         dUs == ApplyLeave([dosUnits EXCEPT ![s].books = @ - 1, ![s].acted = TRUE, ![e] = dSm.unit], e)
         \* Simulator combat.ts:448 / rust combat.rs:528 skips setMorale when Mode = "DIFF_BOOK"!
         sNewHp == IF simUnits[e].hp > 0 THEN simUnits[e].hp - 1 ELSE 0
         sE1 == [simUnits[e] EXCEPT !.hp = sNewHp]
         sSm == IF sNewHp > 0
                THEN (IF Mode = "DIFF_BOOK" THEN SetMoraleBookBug(sE1, sE1.morale - 1)
                      ELSE SetMoraleDos(sE1, sE1.morale - 1, confRoll))
                ELSE [unit |-> sE1, draws |-> 0]
         sUs == ApplyLeave([simUnits EXCEPT ![s].books = @ - 1, ![s].acted = TRUE, ![e] = sSm.unit], e)
     IN /\ dosUnits' = dUs
        /\ simUnits' = sUs
        /\ dosRngDraws' = dosRngDraws + 1 + dSm.draws
        /\ simRngDraws' = simRngDraws + 1 + sSm.draws
        /\ actedThisTurn' = actedThisTurn \union {s}
        /\ result' = ComputeResult(dUs)
        /\ phase' = IF ComputeResult(dUs) # "RUNNING" THEN "DONE" ELSE phase
        /\ UNCHANGED <<turn>>

PlayerPassBook(s, ally) ==
  /\ CanActPlayer(dosUnits, s)
  /\ dosUnits[s].books > 0
  /\ ally \in PlayerSlots /\ ally # s /\ dosUnits[ally].status = "FIELD"
  /\ Adjacent(dosUnits[s].pos, dosUnits[ally].pos)
  /\ dosUnits[ally].books = 0
  /\ LET doPass(us) ==
           [us EXCEPT ![s].books = @ - 1,
                      ![ally].books = @ + 1,
                      ![s].acted = TRUE]
     IN /\ dosUnits' = doPass(dosUnits)
        /\ simUnits' = doPass(simUnits)
        /\ actedThisTurn' = actedThisTurn \union {s}
        /\ UNCHANGED <<turn, phase, result, dosRngDraws, simRngDraws>>

StepPass0 ==
  /\ result = "RUNNING"
  /\ phase = "PASS0"
  /\ IF \E s \in PlayerSlots : CanActPlayer(dosUnits, s)
     THEN \E s \in PlayerSlots :
            \/ \E dst \in Tiles : PlayerWaitOrMove(s, dst)
            \/ \E e \in EnemySlots : PlayerAttack(s, e)
            \/ \E a \in PlayerSlots : PlayerUseHeal(s, a)
            \/ \E e \in EnemySlots : PlayerUseTacticBook(s, e)
            \/ \E a \in PlayerSlots : PlayerPassBook(s, a)
     ELSE /\ phase' = "ENEMY_PREP"
          /\ UNCHANGED <<turn, result, dosUnits, simUnits, dosRngDraws, simRngDraws, actedThisTurn>>

\* ---------------------------------------------------------------------------
\* Step 4: 1cb6:3f5c..3f7d Enemy Pass Prep (regen + tryCure on slots 15..44)
\*   - MAIN.EXE calls 7cc8(slot) for EVERY enemy slot (even EMPTY/RETREATED!)
\*   - context.ts / rust sim.rs skip non-FIELD slots (Mode = "DIFF_RNG")!
\* ---------------------------------------------------------------------------
StepEnemyPrep ==
  /\ result = "RUNNING"
  /\ phase = "ENEMY_PREP"
  /\ \E cureSucceeds \in BOOLEAN :
     LET dosConf == {e \in EnemySlots : dosUnits[e].status = "FIELD" /\ dosUnits[e].confused}
         simConf == {e \in EnemySlots : simUnits[e].status = "FIELD" /\ simUnits[e].confused}
         upd(us, conf) == [s \in AllSlots |->
             IF s \in conf /\ cureSucceeds THEN [us[s] EXCEPT !.confused = FALSE] ELSE us[s]]
     IN /\ dosUnits' = upd(dosUnits, dosConf)
        /\ simUnits' = upd(simUnits, simConf)
        /\ dosRngDraws' = dosRngDraws + 2 * Cardinality(EnemySlots) + Cardinality(dosConf)
        /\ simRngDraws' = simRngDraws
             + 2 * (IF Mode = "DIFF_RNG"
                    THEN Cardinality({e \in EnemySlots : simUnits[e].status = "FIELD"})
                    ELSE Cardinality(EnemySlots))
             + Cardinality(simConf)
        /\ phase' = "PASS1"
        /\ UNCHANGED <<turn, result, actedThisTurn>>

\* ---------------------------------------------------------------------------
\* Step 5: 1cb6:3f32 Pass 1 (Enemy AI units)
\* ---------------------------------------------------------------------------
CanActEnemy(us, e) ==
  e \in EnemySlots /\ us[e].status = "FIELD" /\ ~us[e].acted /\ ~us[e].confused

EnemyAct(e) ==
  /\ CanActEnemy(dosUnits, e)
  /\ LET adjP == {p \in PlayerSlots : dosUnits[p].status = "FIELD" /\ Adjacent(dosUnits[e].pos, dosUnits[p].pos)}
     IN IF adjP # {}
        THEN \E p \in adjP, confRoll \in BOOLEAN :
               LET doHit(us) ==
                     LET newHp == IF us[p].hp > 0 THEN us[p].hp - 1 ELSE 0
                         uP1 == [us[p] EXCEPT !.hp = newHp]
                         sm == IF newHp > 0 THEN SetMoraleDos(uP1, uP1.morale - 1, confRoll)
                               ELSE [unit |-> uP1, draws |-> 0]
                         us1 == [us EXCEPT ![e].acted = TRUE, ![p] = sm.unit]
                     IN [units |-> ApplyLeave(us1, p), draws |-> sm.draws]
                   dRes == doHit(dosUnits)
                   sRes == doHit(simUnits)
               IN /\ dosUnits' = dRes.units
                  /\ simUnits' = sRes.units
                  /\ dosRngDraws' = dosRngDraws + dRes.draws
                  /\ simRngDraws' = simRngDraws + sRes.draws
                  /\ actedThisTurn' = actedThisTurn \union {e}
                  /\ result' = ComputeResult(dRes.units)
                  /\ phase' = IF ComputeResult(dRes.units) # "RUNNING" THEN "DONE" ELSE phase
                  /\ UNCHANGED <<turn>>
        ELSE \* Wait in place
             /\ dosUnits' = [dosUnits EXCEPT ![e].acted = TRUE]
             /\ simUnits' = [simUnits EXCEPT ![e].acted = TRUE]
             /\ actedThisTurn' = actedThisTurn \union {e}
             /\ UNCHANGED <<turn, phase, result, dosRngDraws, simRngDraws>>

StepPass1 ==
  /\ result = "RUNNING"
  /\ phase = "PASS1"
  /\ IF \E e \in EnemySlots : CanActEnemy(dosUnits, e)
     THEN \E e \in EnemySlots : EnemyAct(e)
     ELSE /\ phase' = "TURN_END"
          /\ UNCHANGED <<turn, result, dosUnits, simUnits, dosRngDraws, simRngDraws, actedThisTurn>>

StepTurnEnd ==
  /\ result = "RUNNING"
  /\ phase = "TURN_END"
  /\ turn' = turn + 1
  /\ phase' = "TURN_START"
  /\ UNCHANGED <<result, dosUnits, simUnits, dosRngDraws, simRngDraws, actedThisTurn>>

StutterDone ==
  /\ phase = "DONE"
  /\ UNCHANGED vars

Next ==
  \/ StepTurnStart
  \/ StepPlayerCure
  \/ StepPass0
  \/ StepEnemyPrep
  \/ StepPass1
  \/ StepTurnEnd
  \/ StutterDone

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* ===========================================================================
\* SAFETY INVARIANTS (Verified exhaustively by TLC)
\* ===========================================================================
TypeOK ==
  /\ turn \in 0..MaxTurn
  /\ phase \in {"TURN_START", "PLAYER_CURE", "PASS0", "ENEMY_PREP", "PASS1", "TURN_END", "DONE"}
  /\ result \in {"RUNNING", "WIN", "LOSS"}
  /\ dosUnits \in [AllSlots -> UnitRecord]
  /\ simUnits \in [AllSlots -> UnitRecord]

NoTileCollision ==
  \A s1, s2 \in AllSlots :
    (s1 # s2 /\ dosUnits[s1].status = "FIELD" /\ dosUnits[s2].status = "FIELD")
      => dosUnits[s1].pos # dosUnits[s2].pos

NoDoubleAct ==
  \A s \in AllSlots : s \in actedThisTurn => dosUnits[s].acted

ZeroMoraleConfusedMustLeave ==
  \A s \in AllSlots : ~MustLeave(dosUnits[s])

TotalBooks(us) == us[0].books + us[1].books + us[2].books + us[3].books
ItemConservation ==
  /\ TotalBooks(dosUnits) <= 1
  /\ dosUnits[0].heals <= 1

MonotonicEnd ==
  (result # "RUNNING") => (phase = "DONE")

\* ===========================================================================
\* DIFFERENTIAL PARITY INVARIANT (DOSBox MAIN.EXE == Simulator)
\*   Must HOLD when Mode = "DOSBOX"; TLC finds exact counterexamples in DIFF_*!
\* ===========================================================================
ExactStateParity ==
  /\ dosUnits = simUnits
  /\ dosRngDraws = simRngDraws

\* ===========================================================================
\* LIVENESS PROPERTY (Temporal)
\* ===========================================================================
EventualTermination == <>(result # "RUNNING")

=============================================================================
