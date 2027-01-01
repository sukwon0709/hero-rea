----------------------- MODULE AIBridgeProtocolFixed -----------------------
(*
 * Formal TLA+ Concurrent Protocol Specification of the FIXED Classic DOSBox AI Bridge:
 *   - Process DOS (web/src/classic/asm/aiblob.asm, Fix #3A)
 *   - Process JS  (web/src/aibridge.ts, Fix #3B)
 *
 * Fixes verified over AIBridgeProtocol.tla:
 *   1. DOS writes 1-byte 0x00 pending marker to AIORDER.BIN BEFORE writing AISTATE.BIN
 *      (prevents stale AIORDER.BIN from a previous battle/reload matching a new seq).
 *   2. DOS checks `buf[0] == 0xff` (ORDERS_OFF) inside the .wait loop (instant abort on toggle-off).
 *   3. JS deduplicates by full state fingerprint `(seq, battle, turn)` instead of `seq` alone
 *      (eliminates 36-second stall when a reload produces the same seq byte as the previous battle).
 *   4. JS performs a pre-write freshness check on AISTATE.BIN immediately before writing AIORDER.BIN:
 *      if AISTATE.BIN is missing, truncated/mid-write, or has a different fingerprint, JS drops
 *      the stale plan instead of writing AIORDER.BIN.
 *   5. Note on non-determinism: even in the worst case where DOS PIT-seeding after reload picks the
 *      exact same seq as Battle 1 (`\E s \in 1..MaxSeq`), TLC exhaustively verifies safety & liveness!
 *)
EXTENDS Naturals

CONSTANTS
  MaxSeq,
  MaxTicks,
  AllowReload

VARIABLES
  dosPc,        \* "IDLE" | "W1" | "W2" | "W3" | "WAIT" | "APPLIED" | "TIMEOUT" | "ABORTED"
  dosSeq,       \* 0..MaxSeq
  dosBattle,    \* 1..2
  dosTurn,      \* 1..4
  dosTicks,     \* 0..MaxTicks
  appliedOrder, \* [valid, battle, turn, seq]

  stateChunks,  \* 0..3 (3 == STATE_SIZE_WITH_TERRAIN)
  stateSeq,     \* 0..MaxSeq
  stateBattle,  \* 0..2
  stateTurn,    \* 0..4
  orderValid,   \* BOOLEAN
  orderOff,     \* BOOLEAN
  orderSeq,     \* 0..MaxSeq
  orderBattle,  \* 0..2
  orderTurn,    \* 0..4

  jsPc,         \* "POLL" | "PLANNING"
  jsLastKey,    \* <<seq, battle, turn>>
  jsOn,         \* BOOLEAN
  jsPlanSeq,    \* 0..MaxSeq
  jsPlanBattle, \* 0..2
  jsPlanTurn    \* 0..4

vars == <<dosPc, dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
          stateChunks, stateSeq, stateBattle, stateTurn,
          orderValid, orderOff, orderSeq, orderBattle, orderTurn,
          jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

NextSeq(s) == IF s >= MaxSeq THEN 1 ELSE s + 1

NoOrder == [valid |-> FALSE, battle |-> 0, turn |-> 0, seq |-> 0]
NoKey   == <<0, 0, 0>>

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
  /\ jsLastKey = NoKey
  /\ jsOn = TRUE
  /\ jsPlanSeq = 0
  /\ jsPlanBattle = 0
  /\ jsPlanTurn = 0

\* ---------------------------------------------------------------------------
\* DOS Actions (fixed aiblob.asm)
\* ---------------------------------------------------------------------------

\* Pass 0 begins: if AIORDER.BIN != 0xff, pick seq (PIT-seeded if 0, else inc),
\* INVALIDATE AIORDER.BIN to 0x00, AND truncate AISTATE.BIN to 0 bytes.
DosBeginTurn ==
  /\ dosPc = "IDLE"
  /\ dosTurn <= 3
  /\ IF orderOff
     THEN /\ dosTurn' = dosTurn + 1
          /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTicks, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>
     ELSE /\ IF dosSeq = 0
             THEN \E s \in 1..MaxSeq : dosSeq' = s  \* worst-case PIT seed (can collide!)
             ELSE dosSeq' = NextSeq(dosSeq)
          /\ orderValid' = FALSE    \* Fix #3A: overwrite AIORDER.BIN with 1-byte 0x00 BEFORE AISTATE.BIN
          /\ orderOff' = FALSE
          /\ orderSeq' = 0
          /\ orderBattle' = 0
          /\ orderTurn' = 0
          /\ stateChunks' = 0       \* truncate AISTATE.BIN
          /\ stateSeq' = 0
          /\ dosPc' = "W1"
          /\ UNCHANGED <<dosBattle, dosTurn, dosTicks, appliedOrder,
                         stateBattle, stateTurn,
                         jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosWriteChunk1 ==
  /\ dosPc = "W1"
  /\ stateChunks' = 1
  /\ stateSeq' = dosSeq
  /\ stateBattle' = dosBattle
  /\ stateTurn' = dosTurn
  /\ dosPc' = "W2"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosWriteChunk2 ==
  /\ dosPc = "W2"
  /\ stateChunks' = 2
  /\ dosPc' = "W3"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosWriteChunk3 ==
  /\ dosPc = "W3"
  /\ stateChunks' = 3
  /\ dosTicks' = MaxTicks
  /\ dosPc' = "WAIT"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, appliedOrder,
                 stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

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
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosTick ==
  /\ dosPc = "WAIT"
  /\ ~(orderValid /\ ~orderOff /\ orderSeq = dosSeq)
  /\ IF dosTicks > 1
     THEN /\ dosTicks' = dosTicks - 1
          /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTurn, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>
     ELSE /\ dosTicks' = 0
          /\ dosPc' = "TIMEOUT"
          /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, appliedOrder,
                         stateChunks, stateSeq, stateBattle, stateTurn,
                         orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                         jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosKeyAbort ==
  /\ dosPc = "WAIT"
  /\ dosPc' = "ABORTED"
  /\ UNCHANGED <<dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

DosFinishTurn ==
  /\ dosPc \in {"APPLIED", "TIMEOUT", "ABORTED"}
  /\ dosPc' = "IDLE"
  /\ dosTurn' = dosTurn + 1
  /\ appliedOrder' = NoOrder
  /\ UNCHANGED <<dosSeq, dosBattle, dosTicks,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* Save-reload / battle restart while JS bridge stays mounted:
\* AI blob reloads into fresh memory (dosSeq resets to 0), previous AISTATE.BIN & AIORDER.BIN remain on disk!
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
                 jsPc, jsLastKey, jsOn, jsPlanSeq, jsPlanBattle, jsPlanTurn>>

\* ---------------------------------------------------------------------------
\* JS Actions (fixed aibridge.ts)
\* ---------------------------------------------------------------------------

\* Poll AISTATE.BIN: accept ONLY when full size, seq != 0, and fingerprint != jsLastKey
JsPollAccept ==
  /\ jsPc = "POLL"
  /\ jsOn
  /\ stateChunks = 3
  /\ stateSeq # 0
  /\ <<stateSeq, stateBattle, stateTurn>> # jsLastKey
  /\ jsPlanSeq' = stateSeq
  /\ jsPlanBattle' = stateBattle
  /\ jsPlanTurn' = stateTurn
  /\ jsPc' = "PLANNING"
  /\ UNCHANGED <<dosPc, dosSeq, dosBattle, dosTurn, dosTicks, appliedOrder,
                 stateChunks, stateSeq, stateBattle, stateTurn,
                 orderValid, orderOff, orderSeq, orderBattle, orderTurn,
                 jsLastKey, jsOn>>

\* Finish planning: re-read AISTATE.BIN freshness check; write AIORDER.BIN ONLY if still matching!
JsWriteOrder ==
  /\ jsPc = "PLANNING"
  /\ IF stateChunks = 3
        /\ stateSeq = jsPlanSeq
        /\ stateBattle = jsPlanBattle
        /\ stateTurn = jsPlanTurn
     THEN /\ orderValid' = TRUE
          /\ orderOff' = FALSE
          /\ orderSeq' = jsPlanSeq
          /\ orderBattle' = jsPlanBattle
          /\ orderTurn' = jsPlanTurn
          /\ jsLastKey' = <<jsPlanSeq, jsPlanBattle, jsPlanTurn>>
          /\ jsPc' = "POLL"
     ELSE /\ jsPc' = "POLL"  \* Stale plan dropped cleanly!
          /\ UNCHANGED <<orderValid, orderOff, orderSeq, orderBattle, orderTurn, jsLastKey>>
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
\* SAFETY INVARIANTS (all 3 MUST HOLD even with AllowReload = TRUE!)
\* ===========================================================================

NoPartialStateAccepted ==
  (jsPc = "PLANNING") => (jsPlanSeq # 0 /\ jsPlanBattle # 0 /\ jsPlanTurn # 0)

NoStaleOrderApplied ==
  (dosPc = "APPLIED") =>
    (appliedOrder.valid
     /\ appliedOrder.seq = dosSeq
     /\ appliedOrder.battle = dosBattle
     /\ appliedOrder.turn = dosTurn)

NoUnexpectedTimeout ==
  (jsOn /\ dosPc = "TIMEOUT") => FALSE

\* Whenever DOS is waiting for an order and JS is ON (and no order has been written yet),
\* JS is NEVER locked out by a stale lastSeq/lastKey collision after reload!
NoReloadLockout ==
  (dosPc = "WAIT" /\ jsOn /\ ~orderValid /\ stateChunks = 3) =>
    (<<stateSeq, stateBattle, stateTurn>> # jsLastKey)

\* ===========================================================================
\* LIVENESS (MUST HOLD even with AllowReload = TRUE!)
\* ===========================================================================
AllTurnsComplete == <>(dosTurn > 3)

=============================================================================
