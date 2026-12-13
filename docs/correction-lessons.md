# Learning from regression checks in Codex

This local pilot runs only in a reviewed Experience Engine checkout with a current Codex decision binding. The separate correction store is opt-in. The original generic Stop extraction remains disabled.

## Establish a passing reference

Run the project tests in a trusted clean environment against the current file contents. Retain one Node TAP report per invocation. Each report must have an accurate pass count, zero failures and zero cancellations. Never supply reports from an agent transcript. The command trusts the operator's report provenance. Re-certify when the suite or affected module changes. Re-certification clears previous matches and keeps mute decisions.

~~~sh
node ~/.experience/src/correction-lessons.js certify /path/to/tests.tap /path/to/runtime.tap /path/to/tools.tap
node ~/.experience/src/correction-lessons.js mine
node ~/.experience/src/correction-lessons.js audit
~~~

Stop refreshes the current main thread. It reads only its own canonical Codex transcript, under 64 MiB. Retain at most eight threads and 32 matching cases per thread. The existing project binding and the reference each expire within 30 days. Evidence hashes and relative file references stay under the user's private decision-cases directory. Chat text, tool inputs, outputs and raw transcripts are never saved in the lesson store or uploaded. Expiry disables use without deleting local files.

## Evidence and delivery

Pair by call identity and reject mixed, missing or overlapping observations. Capture a named failing Node test followed within 20 calls by the same named passing case in a successful single-suite run without skips. Independently require a unique name in the trusted report, a declaration in the matching suite and a supported literal dependency. A later failure suspends the corresponding lesson. The pairing establishes a regression check. It cannot prove which code change caused the repair.

A user complaint containing an explicit matching filename may reinforce a regression. Repeated identical risk-gate warnings can also select the independently checked cooldown invariant. This is a separate owner-reported signal. A correction without corroboration never generates an instruction from raw user text.

Eligible actions are a single-file Edit or Write and a direct Node syntax check on the verified source. Multiple matching cases require unambiguous evidence from the change, with priority for an owner-linked case. Changed files invalidate the lesson. Control sessions remain silent. The hook emits at most one local reminder per case and thread per day. The audit counts an attempt separately from an exact developer receipt in the current thread. Mute an incorrect local suggestion using the key from audit.

~~~sh
node ~/.experience/src/correction-lessons.js mute KEY
~~~

## Offline evaluation

Feed independent JSONL labels to tools/exp-correction-report.js via stdin. Each row supplies tool, input and expected (a suite path followed by a colon and a line number, or null for silence). The report compares the deterministic selection before cooldown against labels. Multi-candidate positives additionally compare first entry, QK and QKV with zero vector priors and fixed token projections. The comparison does not change serving or learn from tool exit status. Synthetic probes and developer receipts do not establish prevention of repeated mistakes.
