# Swarm agent contract (R&D, ground only)

**Status:** R&D (GAU-308, steps 2-5). A ground testbed on Argo's delay-tolerant relay. Nothing here is a
capability claim. The code is `tools/argo/swarm.go`, tested by `tools/argo/swarm_test.go`.
Plan: GAU-308 (11 Dec 2026).

## What it is NOT
- Not flight software and not tested on any spacecraft, flight processor or radio.
- No radiation, thermal or power modelling: budgets are numbers in a table, and bit flips are simulated
  only as corrupted messages in transit (not memory upsets).
- No real orbit or contact plan. Link outages are random (seeded) intervals.
- The monitor is a simple rule set. It is not formally verified, and the "physical limits" are
  placeholder numbers, not a vehicle's real limits.
- No quorum or 2-of-3 voting yet (plan layer 6), and no agent learning.

## Identity
- An agent is a node with an Argo key pair (`NodeKeys`, `tools/argo/bpsec.go`): Ed25519 for signatures,
  HPKE ML-KEM-768+X25519 for sealing. Its endpoint is `dtn://<agent>/swarm` (RFC 9171 §4.2.5).
- The ground issuer has its own Ed25519 key. Agents pin the issuer's public key and each peer's `PeerKey`.

## Capability grant
A grant says what an agent may do and until when. Fields, CBOR-encoded in this order and signed by
the issuer over `"argo-swarm-cap-1" || body`:

| Field | Meaning |
|---|---|
| `agent` | agent name |
| `key` | the agent's Ed25519 public key (the grant is bound to the key, not only the name) |
| `actions` | allowed action classes, sorted (`observe`, `maneuver`, `downlink`; `hold` is always allowed) |
| `not_before`, `expires` | DTN time (ms since 2000-01-01 UTC, RFC 9171 §4.2.6) |
| `issuer` | issuer name |

An unsigned, expired, not-yet-valid or wrong-key grant blocks every action except the fallback.

## Messages
Every message is the payload of one BPv7 bundle (RFC 9171), signed by the sender (Argo block 192,
Ed25519). Commands are also sealed to the receiver (Argo block 193, HPKE): sign, then seal; the primary
block is bound in the HPKE `info`. A receiver drops a message that fails CRC, signature, seal or expiry
checks, or whose `from` differs from the bundle source. An unsealed command is refused.

| Type | Sender | Meaning |
|---|---|---|
| `command` (5) | ground | task, action, parameter, scheduled time, `owner` (the primary agent; others hold it on standby) |
| `proposal` (1) | agent | what it is about to do, before the monitor decides |
| `claim` (2) | agent | takes over a standby task when the owner has been silent too long |
| `result` (3) | agent | the verdict and what actually ran |
| `heartbeat` (4) | agent | alive, plus the head (seq, hash) of its decision log so peers witness it |

Payload: CBOR array `[1, type, from, seq, task, action, param, at, owner, log_seq, log_head]`.

## Store and forward
Each node keeps an outbox and retries over whatever link is up; the bundle lifetime bounds the retries.
Agents run scheduled tasks while cut off and send the results when a link returns. In the testbed the sender
learns of delivery at once (a link-layer acknowledgement); Argo's relay uses end-to-end receipts instead.
Outboxes and duplicate filters are capped.

## Resource budget
Each agent has an energy budget per period (mWh) and a transmit budget per period (bytes), refilled at the
period boundary. Every action class has a cost. The monitor blocks an action that would overdraw the budget.

## Monitor (Simplex pattern)
- Every proposed action goes through a `SwarmScorer` before it runs. The default scorer is rule-based:
  capability, then budget, then physical limit.
- On a block the action does not run. The class's safe fallback (`hold`: no thrust, payload off, keep
  listening) runs instead.
- A scorer that panics blocks the action (fail closed). So does a full decision log: no record, no action.
- **Adapter point:** a scorer for the Gauss inference trust record (GAU-57) plugs into `swarmChain`.
  It must run on the node. The testbed never calls the backend.

## Decision log
Each agent appends one record per decision:

`agent, seq, prev, at, inputs, task, proposed, param, executed, score, verdict, reason, sig`

- `inputs`: SHA-256 of the input message payload(s).
- `prev`: SHA-256 of the previous record (body plus signature). The first record uses 32 zero bytes.
- `sig`: Ed25519 by the agent over `"argo-swarm-log-1" || CBOR body`.
- Stored as JSON lines.

`argo swarm verify <log.jsonl> <keys.json>` checks each agent's chain:
- an edited record fails its signature;
- a reordered or duplicated record breaks the sequence;
- a missing record leaves a gap;
- a truncated tail falls short of the head peers witnessed in heartbeats.

Tail truncation is detectable only up to the latest witnessed head.

An example run (seed 1, 5 agents) and its replay summary are in `tools/argo/testdata/swarm/`. They use test
keys derived from the seed, so never reuse those keys.
