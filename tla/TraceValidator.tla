--------------------------- MODULE TraceValidator ---------------------------
(*
 * Formal TLA+ Trace Refinement Validator for Real Native DOSBox Executions.
 *
 * Imports `DOSBoxTrace` (auto-generated from real captured AISTATE.BIN snapshots
 * produced by /usr/bin/dosbox running MAIN.EXE + aiblob.asm) and uses TLC to
 * exhaustively verify that the real DOSBox trace satisfies MAIN.EXE's formal
 * transition invariants at every single turn step!
 *)
EXTENDS Naturals, Sequences, FiniteSets, DOSBoxTrace

VARIABLES idx

vars == <<idx>>

Init == idx = 1

Next ==
  IF idx < Len(Trace)
  THEN idx' = idx + 1
  ELSE UNCHANGED idx

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

Cur == Trace[idx]

\* Extract set of all units (ours ++ foes) in snapshot `snap`
AllUnits(snap) ==
  {snap.ours[i] : i \in 1..Len(snap.ours)} \union {snap.foes[j] : j \in 1..Len(snap.foes)}

\* 1. No two active units ever occupy the same hex (x, y) in real DOSBox
TraceNoCollision ==
  \A u1, u2 \in AllUnits(Cur) :
    (u1.slot # u2.slot) => (u1.x # u2.x \/ u1.y # u2.y)

\* 2. Every active unit on the field obeys MAIN.EXE bounds & mustLeave invariant
\*    (flags bit 1 = Confused (2); mustLeave forbids hp=0 or (confused /\ morale=0))
TraceValidUnitBounds ==
  \A u \in AllUnits(Cur) :
    /\ u.hp >= 1
    /\ u.morale >= 0 /\ u.morale <= 100
    /\ u.lv >= 1 /\ u.lv <= 99
    /\ u.exp >= 0 /\ u.exp <= 99
    /\ ~(((u.flags \div 2) % 2 = 1) /\ u.morale = 0)

\* 3. Weather is always valid (0..5) and follows 1cb6:4cac nextWeather step relation
ValidNextWeather(w1, w2) ==
  \E r \in 0..5 :
    LET step == IF w1 > r THEN w1 - 1 ELSE IF w1 < r THEN w1 + 1 ELSE w1
        wrapped == IF step = 0 THEN 5 ELSE IF step = 5 THEN 0 ELSE step
    IN w2 = wrapped

\* 4. Consecutive turn step invariants (checked on every pair Trace[i] -> Trace[i+1])
TraceStepRefinesSpec ==
  (idx < Len(Trace)) =>
    LET nxt == Trace[idx + 1]
    IN /\ nxt.turn = Cur.turn + 1
       /\ nxt.seq = IF Cur.seq = 127 THEN 1 ELSE Cur.seq + 1
       /\ ValidNextWeather(Cur.weather, nxt.weather)
       \* Monotonic EXP: no surviving player unit ever loses cumulative (lv*100 + exp)
       /\ \A i \in 1..Len(Cur.ours), j \in 1..Len(nxt.ours) :
            (Cur.ours[i].slot = nxt.ours[j].slot) =>
              (nxt.ours[j].lv * 100 + nxt.ours[j].exp >= Cur.ours[i].lv * 100 + Cur.ours[i].exp)

TraceReachesEnd == <>(idx = Len(Trace))

=============================================================================
