# §15 acceptance — mesh door (Agent-Mesh)

Scope: this repo's own flows. No phone on a LAN, no carrier: those stay
blocked-physical and are not attempted here.

## A. Scripted module pass: discovery -> call -> audio -> chat -> hangup

```
$ npm run test:acceptance
[ACCEPT] discovery  MKD-20 announce verified, peer 9d16b5d4… visible
[ACCEPT] call       offer sent with Card Genesis fp=bb41bda03110…
[ACCEPT] answer     peer answer applied once
[ACCEPT] audio      local track attached, remote audio received, session connected
[ACCEPT] chat       outbound and inbound chat delivered on the same call, identity unchanged
[ACCEPT] hangup     peer notified, media closed, session removed
[ACCEPT] VERDICT PASS (6/6 steps, no refusals, no crosstalk)
Tests  1 passed (1)
```

What is real here: the MKD-20 announcement is signed and validated by the
real `discovery.ts` code, the Card Genesis is a real signature check, and
the room routes real signals and tracks. What is fake: relay delivery and
media (in-memory fake devices), so this proves the control path, not a
physical microphone.

## B. Shipped UI against the live Mesh-Voice endpoint

```
$ npm run build
$ MESH_AGENT_PUBKEY=f171f528162bf73bf1fb5faa4f9498f54fcbe88cb163f50b08a39c487e39684a \
  npm run smoke:layer2
VERDICT PASS
```

From `SUMMARY_JSON` (run 2026-12-14, mesh-voice pid on 127.0.0.1:10001,
`--layer2`, relays primal + nos.lol):

| Field | Value |
|---|---|
| discovered | true (MKD-20 on the shipped defaults) |
| addedPkMatches | true |
| callStatus | Connected |
| durationPre / durationPost | 00:01 / 00:07 |
| videoFramesSent | 26 to 66 after in-call escalation |
| preChatSentInUi / postChatSentInUi | true / true |
| contextKept | true (same identity before and after escalation) |
| hangupClean | true |
| warns / errors | `[]` / `[]` |

Caveats kept honest: Chrome fake camera and microphone, the callee is the
aiortc endpoint rather than a person, chat receipt is read over the data
channel on our side, and mesh-voice drains inbound video with no avatar
track on that door.

## C. Not covered

- Physical Meshenger phone on the same LAN: blocked-physical.
- Carrier/SIP door: out of scope for this repo.
- Long-haul network impairment beyond the relay-sever and peer-rejoin
  tests in `tests/mesh-reconnect.test.ts`.
