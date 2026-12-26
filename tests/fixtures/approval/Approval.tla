------------------------------ MODULE Approval ------------------------------
EXTENDS Naturals
CONSTANT Calls
VARIABLES phase, automatic, mode, cards, used, proof
vars == <<phase,automatic,mode,cards,used,proof>>
Live == {"wait","ready"}
Init == /\ mode = "default"
        /\ phase = [i \in Calls |-> "new"]
        /\ automatic \in [Calls -> BOOLEAN]
        /\ cards = [i \in Calls |-> 0]
        /\ used = [i \in Calls |-> 0]
        /\ proof = [i \in Calls |-> 0]
Need(i) == ~automatic[i] /\ mode # "full"
Begin(i) ==
  /\ phase[i] = "new"
  /\ phase' = [phase EXCEPT ![i] = IF mode="plan" THEN "dead" ELSE IF Need(i) THEN "wait" ELSE "ready"]
  /\ cards' = [cards EXCEPT ![i] = IF mode#"plan" /\ Need(i) THEN @+1 ELSE @]
  /\ UNCHANGED <<automatic,mode,used,proof>>
Answer(i,j) ==
  /\ phase[i]="wait" /\ i=j
  /\ phase'=[phase EXCEPT ![i]="ready"]
  /\ proof'=[proof EXCEPT ![i]=j]
  /\ UNCHANGED <<automatic,mode,cards,used>>
Stop(i) ==
  /\ phase[i] \in Live
  /\ phase'=[phase EXCEPT ![i]="dead"]
  /\ UNCHANGED <<automatic,mode,cards,used,proof>>
Change(i) ==
  /\ automatic'=[automatic EXCEPT ![i]=~@]
  /\ phase'=[phase EXCEPT ![i]=IF @="ready" /\ automatic[i] /\ mode#"full" /\ proof[i]=0 THEN "dead" ELSE @]
  /\ UNCHANGED <<mode,cards,used,proof>>
Switch(m) ==
  /\ mode'=m /\ mode# m
  /\ phase'=[i \in Calls |-> IF phase[i] \in Live THEN
       IF m="plan" \/ (phase[i]="ready" /\ m#"full") THEN "dead"
       ELSE IF m="full" THEN "ready" ELSE phase[i] ELSE phase[i]]
  /\ UNCHANGED <<automatic,cards,used,proof>>
\* Within a process lifetime (and after terminal persistence across restarts), restoring a stored message never replenishes spent or revoked consent.
Restore(i) ==
  /\ phase[i] # "new"
  /\ UNCHANGED vars
\* j is the observed target binding (session, call ID, server, tool and input).
Send(i,j) ==
  /\ j=i
  /\ phase[i]="ready"
  /\ phase'=[phase EXCEPT ![i]="sent"]
  /\ used'=[used EXCEPT ![j]=@+1]
  /\ UNCHANGED <<automatic,mode,cards,proof>>
Next == (\E i \in Calls: Begin(i) \/ Stop(i) \/ Change(i) \/ Restore(i) \/ (\E j \in Calls: Answer(i,j) \/ Send(i,j)))
        \/ (\E m \in {"default","plan","full"}: Switch(m))
Safe == \A i \in Calls:
    /\ used[i] <= 1 /\ cards[i] <= 1
    /\ proof[i] \in {0,i}
    /\ phase[i]="ready" => (mode#"plan" /\ (~Need(i) \/ proof[i]=i))
    /\ phase[i]="sent" <=> used[i]=1
Spec == Init /\ [][Next]_vars /\ (\A i \in Calls: WF_vars(Send(i,i)))
Settles == \A i \in Calls: (phase[i]="ready") ~> (phase[i] \in {"dead","sent"})
=============================================================================
