# Memory sidecar (Cosmic Brain)

Gauss's evidence memory runs as a separate local service from the private repo
`Pallas117/gauss-brain`. See the [Constellation client](../backend/memory/client.ts),
[route handlers](../backend/server.ts), and [role policy](../backend/rbac.ts) for this repo's API behavior.

```
browser ──/api/rag/*──▶ Constellation backend (:3001, role policy in rbac.ts)
                              │ loopback only
                              ▼
                        memory service (127.0.0.1:3002, no auth of its own)
                              │
                        catalog for ONE audience (public | member | operator)
```

## What it does here

| Route | Policy | Behaviour |
|---|---|---|
| `GET /api/rag/status` | operator | Document, chunk and graph counts plus last index time. Omits local paths. Returns 503 with a reason if the service is unconfigured or unavailable. |
| `POST /api/rag/query` | operator | Accepts `{query, topK?}` with a nonempty query up to 2,000 characters. Passes through the sidecar's answer and keeps sources the sidecar marks `verified: true`. Reduces absolute source paths to file names. |

Indexing and corpus changes are operator tasks on the memory host. Use the runbook in the
authorized `gauss-brain` checkout.

## Configuration

`GAUSS_MEMORY_URL` (default `http://127.0.0.1:3002`, `off` to disable). Only a loopback http
URL is accepted. Anything else is treated as not configured.

**On an internet-facing host, point it at the public instance only.** The Constellation
client uses the configured loopback address. Check which audience catalog that process
serves on the memory host.

## Verify the sidecar you are using

Locate the authorized `gauss-brain` checkout on the memory host and
[verify its path and revision](WORKTREE_ARCHITECTURE.md#verify-the-checkout-and-revision)
before following its runbook. Use that checkout's instructions for starting the service,
indexing a catalog, and approving sources. Constellation's
[ops script](../scripts/ops/gauss-services.sh) records the answer model retirement and
treats the model as opt-in. Check the running service before reporting its behavior.

A document reaches the public catalog only when a person approves it as `public`, at the
checksum they approved. Before approving or citing it, check the passage against the claim.
Correct or qualify unsupported flight, qualification, dose, damage, customer, or QPIN
claims in their source Markdown.

## Cite memory evidence

A source marked verified carries the sidecar's integrity result. Check that the passage
actually supports the claim. Record the audience, source path, chunk ID, source checksum
when present, and catalog index time when available. If a run returns no supporting
passage, record that outcome.

For a runtime observation, record both the Constellation and sidecar revisions and follow
the [evidence and private handoff guidance](WORKTREE_ARCHITECTURE.md#record-evidence-and-hand-off-work).
Reviewing a retrieved passage or a previous response documents what that source says.
Independent reproduction requires a separate run with the recorded inputs.
