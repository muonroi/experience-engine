# Experience Engine — Tools

## qdrant-find.js

Inspect vector-memory collections with the same config and user namespace that
Experience Engine already uses.

### Usage

```bash
# Semantic query across default collections
node tools/qdrant-find.js "experience formation"

# Restrict to one collection and print JSON
node tools/qdrant-find.js "novel case proof" --collection experience-principles --json

# Text/scroll mode when you want raw payload substring matching
node tools/qdrant-find.js "natural bootstrap" --mode scroll --collection experience-behavioral

# Show visible collections
node tools/qdrant-find.js --list-collections
```

Defaults:

- reads `~/.experience/config.json`
- uses the active `EXP_USER` namespace (or `default`)
- searches `experience-principles`, `experience-behavioral`,
  `experience-selfqa`, and `experience-routes`

## exp-holdout-harness.js

Run explicit seed-vs-holdout replay suites against principle candidates and
optionally record retrieval checks in `novelCaseEvidence`. Each suite has
distinct seed and held-out examples. Include unrelated or already-correct
examples in `controls` and set `maxFpr` to a fraction in [0, 1). Text reused
across examples after normalization is rejected. Review paraphrases and
source independence manually. Only the merged top K can count as a match.

On explicit apply, the final observation stores the completed suite under
`suitesV1`. Replaying a named suite replaces that snapshot. Each principle
keeps up to 100 recent suites. Zero-hit suites count in the denominator.
Pass requires a hit in a controlled suite within that suite's false-alert
limit. Uncontrolled suites contribute descriptive counts only. Historical
counters may include implicit touches and are reported separately. No
migration or retroactive pass is inferred. A retrieval pass alone does
not establish prevented mistakes or natural use in another repository.

For the independent public-data study, see
[editor failure study](../experiments/ee-trajectories/README.md).

### Usage

```bash
# Evaluate a fixture without mutating evidence
node tools/exp-holdout-harness.js --fixture ./fixtures/holdout/rerun-loop-family.json

# Replay and write holdout tested/matched counts back to the target principle
node tools/exp-holdout-harness.js --fixture ./fixtures/holdout/rerun-loop-family.json --apply --json

# Run every curated fixture suite in the repo
node tools/exp-holdout-harness.js --fixture ./fixtures/holdout --json
```

## Engine lift and Bayesian confidence

The experiment tools behind ADR-004 (`docs/adrs/004-measured-lift-and-bayesian-confidence.md`).
All read-only.

```bash
# Phase A0: can a holdout detect anything? Prints GO / NO-GO with the reasons.
node tools/exp-outcome-baseline.js --holdout-share 0.15 --weeks 3

# Phase A: analyse the holdout (control − treatment); a decision only on/after --end-date.
node tools/exp-engine-lift.js --end-date 2026-11-01
# Phase B ab: beta − legacy with the pre-registered keep/kill rule.
node tools/exp-engine-lift.js --compare model --end-date 2026-12-01

# B0: legacy vs beta gate on the corpus (Qdrant by default, or --store / --from-file).
node tools/exp-beta-replay.js --json
```

Rehearse all three before real data: simulate a baseline and an experiment with a
planted effect (real writers, real arm hash, rotated logs) into an empty directory,
then point the tools at it. Without `--log` / `--experiment-log` the tools read the log
the server writes (config `experimentLog`, else `EXPERIENCE_EXPERIMENT_LOG`, else
`~/.experience/experiment.jsonl`) and print which file(s) they read.

```bash
node tools/exp-simulate-experiment.js --out /tmp/ee-sim --sessions 1500 --effect 0.25
node tools/exp-outcome-baseline.js --log-dir /tmp/ee-sim --holdout-share 0.2 --weeks 3
node tools/exp-engine-lift.js --log /tmp/ee-sim/experiment.jsonl --end-date 2026-10-22
node tools/exp-beta-replay.js --from-file /tmp/ee-sim/points.json --activity /tmp/ee-sim/activity.jsonl
```

`exp-reset-ignore-count.js --beta` also clears the negative side of `betaEvidence`.

## experience-bulk-seed.js

Bootstrap your experience brain from existing memory/feedback files.
Reads `feedback_*.md` files, converts them to behavioral rules (Tier 1) or principles (Tier 0), and seeds them into Qdrant.

### Prerequisites

- Run `bash .experience/setup.sh` first (configures provider, creates Qdrant collections)
- Node.js 22+

### Usage

```bash
# Default: seed Tier 1 behavioral rules from auto-detected memory dir
node tools/experience-bulk-seed.js

# Dry run — show what would be seeded without writing to Qdrant
node tools/experience-bulk-seed.js --dry-run

# Custom memory directory
node tools/experience-bulk-seed.js --memory-dir /path/to/memory

# Seed as Tier 0 principles instead of Tier 1 rules
node tools/experience-bulk-seed.js --tier 0
```

### Provider Support

bulk-seed uses the same embed provider configured in `~/.experience/config.json`.
No separate configuration needed — whatever you chose in setup.sh applies here.

**Ollama (local):**
```bash
# Just works — uses Ollama config from setup.sh
node tools/experience-bulk-seed.js
```

**OpenAI:**
```bash
# Uses OpenAI embed config from setup.sh (model, key stored in config.json)
node tools/experience-bulk-seed.js
```

**SiliconFlow:**
```bash
# Uses SiliconFlow endpoint/key from config.json
node tools/experience-bulk-seed.js
```

**Custom endpoint:**
```bash
# Uses custom endpoint configured in setup.sh
node tools/experience-bulk-seed.js
```

### Troubleshooting

- **"embedDim not set"** — Run `setup.sh` first
- **"Collection dim mismatch"** — Re-run `setup.sh` (it recreates collections with correct dims)
- **"Cannot load experience-core.js"** — Run `setup.sh` to install engine files
