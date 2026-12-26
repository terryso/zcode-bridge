-------------------------- MODULE InteractionLifecycle --------------------------
EXTENDS Naturals, FiniteSets

(*
  Supplemental opt-in interaction model. The existing TurnLifecycle and RunLifecycle
  models still own prompt/worker lifecycle. This model isolates a business request
  id in one run/session/turn/attempt/kind, its two re-announcing RPC ids, and a
  two-question batch (the last stage represents a single-question batch).

  A staged choice is accepted once per public id. The last question or one
  explicit approval decision resolves the one group promise. Re-announcements
  during the original active scope share that promise; already attached transport
  requests may still write the original immutable result when the scope ends,
  but new frames for a closed or wrong scope get a conservative answer. A bridge
  write is not an acknowledgement that the model consumed the decision.

  The group promise has no authoritative remote acknowledgement in the legacy
  reverse protocol. Any answer submitted before owner loss may have unknown
  delivery. It cannot be made pending again or replayed as a new turn.
  P2 rejects continuation because no authoritative durable latest-turn anchor
  is verified. A quota failure is terminal for interactive runs.

  Real-schema validation, socket ownership and payload redaction are tested at
  the CLI/host boundary rather than simulated here. The model permits terminal
  events to race queued original transport replies; loss forbids further writes.
*)
CONSTANTS TransportIds, QuestionIds

VARIABLES kind, runState, interaction, seen, responses, staleReplies, staged,
          stageCount, claims, choice, claimOrigin, foreignAttempt, continuation, quotaRetry

vars == <<kind, runState, interaction, seen, responses, staleReplies, staged,
          stageCount, claims, choice, claimOrigin, foreignAttempt, continuation, quotaRetry>>

Kinds == {"question", "approval"}
RunStates == {"active", "stopped", "owner_lost", "completed", "quota_failed", "superseded"}
Interactions == {"absent", "pending", "submitted", "closed"}
Decisions == {"answer", "allow_once", "deny", "cancel"}
NoChoice == "none"

Conservative == IF kind = "approval" THEN "deny" ELSE "cancel"

Init ==
    /\ kind \in Kinds
    /\ runState = "active"
    /\ interaction = "absent"
    /\ seen = {}
    /\ responses = [id \in TransportIds |-> NoChoice]
    /\ staleReplies = [id \in TransportIds |-> NoChoice]
    /\ staged = {}
    /\ stageCount = 0
    /\ claims = 0
    /\ choice = NoChoice
    /\ claimOrigin = NoChoice
    /\ foreignAttempt = NoChoice
    /\ continuation = NoChoice
    /\ quotaRetry = 0

Announce(id) ==
    /\ runState = "active"
    /\ interaction # "closed"
    /\ id \in TransportIds \ seen
    /\ seen' = seen \cup {id}
    /\ interaction' = IF interaction = "absent" THEN "pending" ELSE interaction
    /\ UNCHANGED <<kind, runState, responses, staleReplies, staged, stageCount, claims,
                   choice, claimOrigin, foreignAttempt, continuation, quotaRetry>>

(* A stale re-announcement is answered conservatively rather than attaching
   to the old group, including after a superseding turn begins. *)
AnnounceClosed(id) ==
    /\ interaction = "closed"
    /\ runState \in {"active", "superseded"}
    /\ id \in TransportIds \ seen
    /\ staleReplies[id] = NoChoice
    /\ staleReplies' = [staleReplies EXCEPT ![id] = Conservative]
    /\ UNCHANGED <<kind, runState, interaction, seen, responses, staged, stageCount, claims,
                   choice, claimOrigin, foreignAttempt, continuation, quotaRetry>>

(* Synchronously stage one authorized public choice. The final stage claims
   the business group; every earlier stage leaves the original RPC pending. *)
StageQuestion(q) ==
    /\ kind = "question"
    /\ runState = "active"
    /\ interaction = "pending"
    /\ q \in QuestionIds \ staged
    /\ staged' = staged \cup {q}
    /\ stageCount' = stageCount + 1
    /\ interaction' = IF staged' = QuestionIds THEN "submitted" ELSE "pending"
    /\ claims' = IF interaction' = "submitted" THEN claims + 1 ELSE claims
    /\ choice' = IF interaction' = "submitted" THEN "answer" ELSE choice
    /\ claimOrigin' = IF interaction' = "submitted" THEN "exact" ELSE claimOrigin
    /\ UNCHANGED <<kind, runState, seen, responses, staleReplies,
                   foreignAttempt, continuation, quotaRetry>>

ClaimApproval(decision) ==
    /\ kind = "approval"
    /\ runState = "active"
    /\ interaction = "pending"
    /\ decision \in {"allow_once", "deny"}
    /\ interaction' = "submitted"
    /\ claims' = claims + 1
    /\ choice' = decision
    /\ claimOrigin' = "exact"
    /\ UNCHANGED <<kind, runState, seen, responses, staleReplies, staged, stageCount,
                   foreignAttempt, continuation, quotaRetry>>

(* A transport write is independent of the caller receiving "submitted"
   from the control socket. A response may race with the end of its turn.
   Different RPC ids attached to the original promise get the same result. *)
Reply(id) ==
    /\ runState # "owner_lost"
    /\ interaction \in {"submitted", "closed"}
    /\ id \in seen
    /\ responses[id] = NoChoice
    /\ choice \in Decisions
    /\ responses' = [responses EXCEPT ![id] = choice]
    /\ UNCHANGED <<kind, runState, interaction, seen, staleReplies, staged, stageCount,
                   claims, choice, claimOrigin, foreignAttempt, continuation, quotaRetry>>

(* Deadline or conflicting reannouncement: withdraw all unsubmitted ids and settle the promise safely.
   Any partial stage cannot become a completed group answer. *)
ExpireOrConflict ==
    /\ runState = "active"
    /\ interaction = "pending"
    /\ interaction' = "closed"
    /\ choice' = Conservative
    /\ UNCHANGED <<kind, seen, runState, responses, staleReplies, staged, stageCount,
                   claims, claimOrigin, foreignAttempt, continuation, quotaRetry>>

(* Turn end, stop, loss, superseding turn, quota failure close the route.
   Pending groups get a conservative resolution. Submitted groups retain
   the immutable promise, whose delivery is not remotely acknowledged. *)
Finish(reason) ==
    /\ runState = "active"
    /\ reason \in RunStates \ {"active"}
    /\ runState' = reason
    /\ interaction' = IF interaction = "absent" THEN "absent" ELSE "closed"
    /\ choice' = IF interaction = "pending" THEN Conservative ELSE choice
    /\ UNCHANGED <<kind, seen, responses, staleReplies, staged, stageCount,
                   claims, claimOrigin, foreignAttempt, continuation, quotaRetry>>

(* Wrong session/turn/attempt,
   or expired public id. Does not modify the selected request. *)
WrongScope ==
    /\ foreignAttempt = NoChoice
    /\ foreignAttempt' = "refused"
    /\ UNCHANGED <<kind, runState, interaction, seen, responses, staleReplies,
                   staged, stageCount, claims, choice, claimOrigin, continuation, quotaRetry>>

(* Explicit continuation with no authoritative durable latest-turn anchor. *)
TryContinue ==
    /\ runState # "active"
    /\ continuation = NoChoice
    /\ continuation' = "refused"
    /\ UNCHANGED <<kind, runState, interaction, seen, responses, staleReplies,
                   staged, stageCount, claims, choice, claimOrigin, foreignAttempt, quotaRetry>>

Next ==
    \/ \E id \in TransportIds: Announce(id)
    \/ \E id \in TransportIds: AnnounceClosed(id)
    \/ \E q \in QuestionIds: StageQuestion(q)
    \/ \E decision \in {"allow_once", "deny"}: ClaimApproval(decision)
    \/ \E id \in TransportIds: Reply(id)
    \/ ExpireOrConflict
    \/ \E reason \in RunStates \ {"active"}: Finish(reason)
    \/ WrongScope
    \/ TryContinue

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ kind \in Kinds
    /\ runState \in RunStates
    /\ interaction \in Interactions
    /\ seen \subseteq TransportIds
    /\ responses \in [TransportIds -> Decisions \cup {NoChoice}]
    /\ staleReplies \in [TransportIds -> Decisions \cup {NoChoice}]
    /\ staged \subseteq QuestionIds
    /\ stageCount \in 0..(Cardinality(QuestionIds) + 1)
    /\ claims \in 0..2
    /\ choice \in Decisions \cup {NoChoice}
    /\ claimOrigin \in {NoChoice, "exact", "foreign"}
    /\ foreignAttempt \in {NoChoice, "refused", "accepted"}
    /\ continuation \in {NoChoice, "refused", "sent"}
    /\ quotaRetry \in 0..1

OneLogicalClaim ==
    /\ claims <= 1
    /\ stageCount = Cardinality(staged)

OnlyExactScopedClaims ==
    /\ claims > 0 => claimOrigin = "exact"
    /\ foreignAttempt # "accepted"

SameDecisionOnEveryRPC ==
    /\ \A id \in TransportIds:
          responses[id] # NoChoice => /\ id \in seen
                                         /\ responses[id] = choice
    /\ \A id \in seen: staleReplies[id] = NoChoice

ClosedRouteNeverRegrants ==
    \A id \in TransportIds: staleReplies[id] # NoChoice => staleReplies[id] = Conservative

OnlyExplicitGrant ==
    choice = "allow_once" => /\ kind = "approval" /\ claimOrigin = "exact" /\ claims = 1

NoPartialBatchSubmitted ==
    /\ kind = "question" /\ choice = "answer" => staged = QuestionIds /\ claims = 1

NoPendingAfterTerminal ==
    runState # "active" => interaction # "pending"

UnknownCannotBecomeActionable ==
    runState # "active" /\ claims > 0 => interaction = "closed"

NoUnprovenContinuation == continuation # "sent"

NoInteractiveQuotaRetry == quotaRetry = 0

=============================================================================
