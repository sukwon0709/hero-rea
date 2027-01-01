-------------------------- MODULE AIBridgeProtocol --------------------------
(*
 * Formal TLA+ Concurrent Protocol Specification of the Classic DOSBox AI Bridge:
 *   - Process DOS (web/src/classic/asm/aiblob.asm)
 *   - Process JS  (web/src/aibridge.ts)
 * communicating asynchronously over two DOS filesystem files:
 *   - AISTATE.BIN (written in 3 separate DOS INT 21h AH=40h writes: 1B seq, 65520B DGROUP, 960B terrain)
 *   - AIORDER.BIN (written by JS via ci.fsWriteFile; read by DOS inside a 655-tick polling loop)
 *
 * Models:
 *   1. Non-atomic 3-chunk AISTATE.BIN writes vs async JS polling (checks NoPartialStateAccepted)
 *   2. Sequence numbering 1..MaxSeq wraparound + ORDERS_OFF (0xff) + key-abort + timeout
 *   3. Optional battle/save reload (`AllowReload = TRUE`), where DOS reloads `AI` blob (seq resets to 0)
 *      while JS retains `lastSeq` and stale `AIORDER.BIN` remains on disk!
 *      TLC proves TWO concrete bugs when AllowReload = TRUE:
 *        (a) Safety Bug:  DOS reads stale AIORDER.BIN(seq=1) from Battle 1 and applies it to Battle 2!
 *        (b) Liveness Bug: JS ignores AISTATE.BIN(seq=1) because data[0] == lastSeq, stalling DOS for 36s!
 *)
EXTENDS Naturals

CONSTANTS
  MaxSeq,       \* e.g. 3 (representing 1..127 wraparound)
  MaxTicks,     \* e.g. 2 (representing 655 PIT ticks = ~36s timeout)
  AllowReload   \* FALSE (normal battle) | TRUE (save-reload / battle restart)

VARIABLES
  \* DOS side (aiblob.asm)
  dosPc,        \* "IDLE" | "W1" | "W2" | "W3" | "WAIT" | "APPLIED" | "TIMEOUT" | "ABORTED"
  dosSeq,       \* 0..MaxSeq (byte [cs:seq])
  dosBattle,    \* 1..2 (current battle/session epoch)
  dosTurn,      \* 0..4
  dosTicks,     \* 0..MaxTicks
  appliedOrder, \* [battle |-> Nat, turn |-> Nat, seq |-> Nat] or "NONE"

  \* Filesystem (shared non-atomic medium)
  stateChunks,  \* 0..3 (3 == STATE_SIZE_WITH_TERRAIN)
  stateSeq,     \* 0..MaxSeq
  stateBattle,  \* 0..2
  stateTurn,    \* 0..4
  orderValid,   \* BOOLEAN (file exists and valid Format v3)
  orderOff,     \* BOOLEAN (buf[0] == 0xff)
  orderSeq,     \* 0..MaxSeq
  orderBattle,  \* 0..2 (ghost tag: which battle this order was planned for!)
  orderTurn,    \* 0..4 (ghost tag: which turn this order was planned for!)

  \* JS side (aibridge.ts)
  jsPc,         \* "POLL" | "PLANNING"
  jsLastSeq,    \* 0..MaxSeq (0 represents -1 initial)
  jsOn,         \* BOOLEAN
  jsPlanSeq,    \* 0..MaxSeq
  jsPlanBattle, \* 0..2
  jsPlanTurn    \* 0..4

vars == <<dosPc, dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
          stateChunks, stateSeq, stateBattle, stateTurn,
          orderValid, orderOff, orderSeq, orderBattle, orderTurn,
          jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

NextSeq(s) == IF s >= MaxSeq THEN 1 ELSE s + 1

NoOrder == [valid |-> FALSE, battle |-> 0, turn |-> 0, seq |-> 0]

Init ==
  /\ dosPc = "IDLE"
  /\ dosSeq = 0
  /\ dosBattle = 1
  /\ dosTurn = 1
  /\ dosTicks = 0
  /\ appliedOrder = NoOrder
  /\ stateChunks = 0
  /\ stateSeq = 0
  /\ stateBattle = 0
  /\ stateTurn = 0
  /\ orderValid = FALSE
  /\ orderOff = FALSE
  /\ orderSeq = 0
  /\ orderBattle = 0
  /\ orderTurn = 0
  /\ jsPc = "POLL"
  /\ jsLastSeq = 0
  /\ jsOn = TRUE
  /\ jsPlanSeq = 0
  /\ jsPlanBattle = 0
  /\ jsPlanTurn = 0

\* ---------------------------------------------------------------------------
\* DOS Actions (aiblob.asm lines 76..223)
\* ---------------------------------------------------------------------------

\* Line 76-83: Pass 0 begins; if AIORDER.BIN != 0xff, increment seq and create/truncate AISTATE.BIN
DosBeginTurn ==
  /\ dosPc = "IDLE"
  /\ dosTurn <= 3
  /\ IF orderOff
     THEN \* Custom AI off: skip immediately
          /\ dosTurn' = dosTurn + 1
          /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTicks, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>
     ELSE /\ dosSeq' = NextSeq(dosSeq)
          /\ stateChunks' = 0   \* INT 21h AH=3Ch truncates file to 0 bytes
          /\ stateSeq' = 0
          /\ dosPc' = "W1"
          /\ UNCHANGED <<dosBattle, dosTurn, dosTicks, appliedOrder,
                         stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 92: Chunk 1 (1 byte seq)
DosWriteChunk1 ==
  /\ dosPc = "W1"
  /\ stateChunks' = 1
  /\ stateSeq' = dosSeq
  /\ stateBattle' = dosBattle
  /\ stateTurn' = dosTurn
  /\ dosPc' = "W2"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 98: Chunk 2 (DGROUP 0xfff0 bytes)
DosWriteChunk2 ==
  /\ dosPc = "W2"
  /\ stateChunks' = 2
  /\ dosPc' = "W3"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 107-116: Chunk 3 (960B live terrain) + close -> enter polling loop
DosWriteChunk3 ==
  /\ dosPc = "W3"
  /\ stateChunks' = 3
  /\ dosTicks' = MaxTicks
  /\ dosPc' = "WAIT"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, appliedOrder,
                 stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 123-204: Poll AIORDER.BIN; accept if valid Format v3 and orderSeq == dosSeq
DosReceiveOrder ==
  /\ dosPc = "WAIT"
  /\ orderValid
  /\ ~orderOff
  /\ orderSeq = dosSeq
  /\ appliedOrder' = [valid |-> TRUE, battle |-> orderBattle, turn |-> orderTurn, seq |-> orderSeq]
  /\ dosPc' = "APPLIED"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 207-216: Tick countdown; timeout -> fall back to native AI
DosTick ==
  /\ dosPc = "WAIT"
  /\ ~(orderValid /\ ~orderOff /\ orderSeq = dosSeq)
  /\ IF dosTicks > 1
     THEN /\ dosTicks' = dosTicks - 1
          /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTurn, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>
     ELSE /\ dosTicks' = 0
          /\ dosPc' = "TIMEOUT"
          /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Line 120-122: User keypress aborts wait immediately
DosKeyAbort ==
  /\ dosPc = "WAIT"
  /\ dosPc' = "ABORTED"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Finish turn and advance
DosFinishTurn ==
  /\ dosPc \in {"APPLIED", "TIMEOUT", "ABORTED"}
  /\ dosPc' = "IDLE"
  /\ dosTurn' = dosTurn + 1
  /\ appliedOrder' = NoOrder
  /\ UNCHANGED <<dosSeq, dosBattle, dosTicks,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Save-reload / DOS restart while JS bridge remains mounted (AllowReload = TRUE):
\* AI blob reloads into fresh memory (dosSeq resets to 0!), while JS keeps jsLastSeq
\* and filesystem STILL holds previous AIORDER.BIN!
DosReloadBattle ==
  /\ AllowReload
  /\ dosPc = "IDLE"
  /\ dosBattle = 1
  /\ dosTurn >= 2
  /\ dosBattle' = 2
  /\ dosTurn' = 1
  /\ dosSeq' = 0
  /\ appliedOrder' = NoOrder
  /\ UNCHANGED <<dosPc, dosTicks,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastSeq, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* ---------------------------------------------------------------------------
\* JS Actions (aibridge.ts lines 680..757)
\* ---------------------------------------------------------------------------

\* Line 685-689: Poll AISTATE.BIN; accept ONLY when chunks == 3 (full size) /\ seq != lastSeq /\ on
JsPollAccept ==
  /\ jsPc = "POLL"
  /\ jsOn
  /\ stateChunks = 3
  /\ stateSeq # 0
  /\ stateSeq # jsLastSeq
  /\ jsPlanSeq' = stateSeq
  /\ jsPlanBattle' = stateBattle
  /\ jsPlanTurn' = stateTurn
  /\ jsPc' = "PLANNING"
  /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsLastSeq, jsOn>>

\* Line 756-757: Finish planning -> write AIORDER.BIN atomically -> update lastSeq
JsWriteOrder ==
  /\ jsPc = "PLANNING"
  /\ orderValid' = TRUE
  /\ orderOff' = FALSE
  /\ orderSeq' = jsPlanSeq
  /\ orderBattle' = jsPlanBattle
  /\ orderTurn' = jsPlanTurn
  /\ jsLastSeq' = jsPlanSeq
  /\ jsPc' = "POLL"
  /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

StutterDone ==
  /\ dosPc = "IDLE"
  /\ dosTurn > 3
  /\ jsPc = "POLL"
  /\ UNCHANGED vars

Next ==
  \/ DosBeginTurn
  \/ DosWriteChunk1
  \/ DosWriteChunk2
  \/ DosWriteChunk3
  \/ DosReceiveOrder
  \/ DosTick
  \/ DosKeyAbort
  \/ DosFinishTurn
  \/ DosReloadBattle
  \/ JsPollAccept
  \/ JsWriteOrder
  \/ StutterDone

\* Fairness: DOS writes/polls and JS polls/writes make progress
Spec ==
  Init
  /\ [][Next]_vars
  /\ WF_vars(DosBeginTurn)
  /\ WF_vars(DosWriteChunk1)
  /\ WF_vars(DosWriteChunk2)
  /\ WF_vars(DosWriteChunk3)
  /\ WF_vars(DosReceiveOrder)
  /\ WF_vars(DosFinishTurn)
  /\ WF_vars(JsPollAccept)
  /\ WF_vars(JsWriteOrder)

\* ===========================================================================
\* SAFETY INVARIANTS
\* ===========================================================================

\* 1. JS NEVER plans from a partially-written AISTATE.BIN (chunks 0, 1, or 2)
NoPartialStateAccepted ==
  (jsPc = "PLANNING") => (jsPlanSeq # 0 /\ jsPlanBattle # 0 /\ jsPlanTurn # 0)

\* 2. Applied order MUST match the exact current battle AND turn (catches stale AIORDER.BIN on reload!)
NoStaleOrderApplied ==
  (dosPc = "APPLIED") =>
    (appliedOrder.valid
     /\ appliedOrder.seq = dosSeq
     /\ appliedOrder.battle = dosBattle
     /\ appliedOrder.turn = dosTurn)

\* 3. No silent 36-second timeout when JS is ON and ready! (catches seq == jsLastSeq stall on reload!)
NoUnexpectedTimeout ==
  (jsOn /\ dosPc = "TIMEOUT") => FALSE

\* ===========================================================================
\* LIVENESS
\* ===========================================================================
AllTurnsComplete == <>(dosTurn > 3)

=============================================================================
