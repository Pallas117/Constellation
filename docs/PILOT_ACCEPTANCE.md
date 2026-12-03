# Paid replay pilot acceptance baseline (GAU-72, GAU-243, GAU-252)

This is a measurement and acceptance template, not an approved service-level
commitment. Complete every `TBC` with the customer before the pilot starts and
put the agreed values, scope, and success metrics in the signed statement of
work. Do not infer targets from synthetic tests or this repository.

Customer data may be used only under an agreed written scope and data-sharing
terms. Keep customer logs, credentials, names, and contract terms out of this
public repository. Until approved representative data is available, evidence
from fixtures is synthetic-only and does not establish customer validation.

## Requirements to agree before kickoff

| ID | Pilot requirement | Verification and evidence | Target/status |
|---|---|---|---|
| PILOT-REQ-01 | For each input file, Gauss shall account for every parsed row as accepted or rejected with a reason; the report shall identify accepted records, rejected rows, and rows not used because they fall outside the analysis window. | Test the agreed input set; reconcile parsed rows against accepted and rejected rows, and records against the analysis window. Retain the report and input hash, not the customer log, in the delivery record. | The accounting rule is exercised by synthetic fixture tests. Customer-format acceptance: TBC after an approved sample is available. |
| PILOT-REQ-02 | Given identical log bytes, mapping, environment archive, policy, and software revision, Gauss shall produce identical records and evidence-pack output. | Repeat the same run from the same revision and compare records and pack bytes/hashes. Record the revision and hashes. | Synthetic end-to-end repeatability is covered by `pilot run` in `backend/trust/evidence-router.test.ts`; independent reproduction: pending. |
| PILOT-REQ-03 | The replay shall process at least **TBC records per hour** for the agreed maximum input size and analysis window on the named pilot environment. | Run a fixed, customer-approved test dataset on the named environment; record input size, row count, accepted/rejected counts, elapsed time, and calculated throughput. | TBC: customer workload, environment, and minimum rate must be agreed. |
| PILOT-REQ-04 | Gauss shall deliver the replay report and evidence pack within **TBC elapsed time** after receipt of a valid, complete input and mapping. | Timestamp valid-input receipt and delivery of the verified pack; report exclusions, retries, and any customer-caused wait separately. | TBC: start/stop events and maximum elapsed time must be agreed. |
| PILOT-REQ-05 | If a hosted service is in scope, it shall meet **TBC availability** and **TBC support-response** targets during the agreed service window. If the pilot is offline/CLI-only, this requirement shall be marked not applicable in the signed scope rather than treated as passed. | For hosted scope, use timestamped synthetic health probes and an incident/support log over the agreed period; calculate availability using the agreed treatment of maintenance and customer-side outages. | TBC: hosting scope, service window, availability target, and response target. |
| PILOT-REQ-06 | Access to pilot data and functions shall be limited to the named roles and people agreed for the pilot; transport and stored-data protections shall match the written security scope. | Inspect the deployed configuration and run positive and negative role/access checks. Record the tested revision, environment, and results without secrets. | TBC: permitted roles, access list, and required transport/storage protections. |
| PILOT-REQ-07 | Customer data shall be stored only in the agreed locations, accessed only by named permitted roles, used only for the agreed purpose, and deleted according to the agreed retention schedule, including backups. It shall not be used for model training absent explicit written approval. | Inspect the data-flow and access record; at the agreed deletion point, verify deletion from the named locations and record the result without retaining the data itself. | TBC: locations, retention period, backup handling, deletion deadline, and any explicitly approved secondary use. |
| PILOT-REQ-08 | Before replay, Gauss and the customer shall agree the success measures, including record coverage, anomaly review/confirmation method, and report turnaround; the final readout shall show measured results, limitations, and unresolved discrepancies against those measures. | Have the customer-designated operator review the agreed scenarios and readout. Preserve the signed metric definitions and review outcome in the private pilot record. | TBC: scenarios, definitions, thresholds, reviewer, and acceptance decision. |

## Validation scenarios

1. **Input and accounting:** use an approved representative sample when available;
   verify schema mapping, provenance, duplicate/malformed/out-of-order rejection,
   and complete row accounting. Until then, run the versioned synthetic fixture
   and label the result synthetic-only.
2. **Replay and evidence:** replay the agreed time window, inspect trust-record
   provenance and limitations, build the pack, and verify it offline with the
   published keyring. A valid signature establishes pack integrity and signer
   identity under the key policy; it does not establish that the source
   measurements are true.
3. **Operator use:** have the named operator follow the runbook without
   implementation assistance, record elapsed time and questions, and capture
   any discrepancy or usability issue.
4. **Delivery and deletion:** deliver the agreed artifacts through the agreed
   channel, confirm the customer's offline verification, then execute and
   evidence the agreed retention/deletion procedure.

## Pilot go/no-go

Do not start customer-data processing until the data purpose, permitted
categories, locations, roles, retention/deletion (including backups), and
training-use prohibition or explicit approval are written down. Do not call the
pilot accepted while any target or success metric remains `TBC`.

The M2 commercial exit remains the Linear project criterion: one signed paid
pilot and two design partners. Design-partner sample access alone is not a paid
pilot. Record code verification, customer validation, and commercial exit as
separate outcomes.

Related tracking: [GAU-71](https://linear.app/gausstalos/issue/GAU-71/pilot-obtain-xorbita-and-jaops-sample-logs-data-sharing-agreements),
[GAU-72](https://linear.app/gausstalos/issue/GAU-72/pilot-paid-30-day-replay-pilot-sow-terms-price-and-pre-agreed-success),
[GAU-243](https://linear.app/gausstalos/issue/GAU-243/standards-no-product-validation-plan-or-report-for-the-m1-pilot),
[GAU-252](https://linear.app/gausstalos/issue/GAU-252/standards-paid-replay-pilot-has-no-performance-availability-data).
