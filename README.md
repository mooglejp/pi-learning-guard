# pi-learning-guard

Deterministic learned verifiers for Pi Coding Agent 0.84.4. The extension records
incidents and evidence, stages untrusted reflection output, evaluates rules in
shadow mode, and enforces only reviewed active rules.

The design and trust boundaries are documented in
[`pi-self-improving-verifier-design.md`](./pi-self-improving-verifier-design.md).

## Requirements

- Node.js 22.19.0 or newer (`.nvmrc` pins the verified 22.23.2 runtime)
- Pi Coding Agent 0.84.4

```bash
node --version
pi --version
npm install
npm run check
```

## Install in Pi

Try it for one run:

```bash
pi -e /absolute/path/to/pi-learning-guard/extensions/learner/index.ts
```

Install the local Pi package for the current project:

```bash
pi install -l /absolute/path/to/pi-learning-guard
pi list --approve
```

Install it directly from GitHub instead:

```bash
pi install -l git:github.com/mooglejp/pi-learning-guard --approve
```

Or install it for the current user by omitting `-l`. Pi packages execute with the
user's permissions; review the extension before installation.

In an existing Pi TUI, run `/reload` after installation or source changes. To
remove the project-local package without deleting learning records:

```bash
pi remove -l /absolute/path/to/pi-learning-guard --approve
```

## Everyday use

No separate initialization is required. On first use, the extension creates the
project-local `.pi/learning` storage, applies safe retention maintenance, and queues
detected incidents for reflection. Run this once in Pi to enable the isolated
critic with the currently selected model:

```text
/learn setup
```

The confirmation dialog shows the exact model and data scope. After setup, one
queued incident is reflected after each agent run and becomes an improvement for
review. Normal operation only needs these commands:

```text
/learn
/learn review
/learn pause
/learn resume
```

`/learn review` presents pending improvements and lets you apply or reject them.
Verifier candidates enter non-enforcing shadow evaluation first; activation still
requires explicit confirmation and must pass the promotion policy.

The standalone CLI is optional and intended for diagnostics and advanced rule
management. Install it into the current project when needed:

```bash
npm install --save-dev github:mooglejp/pi-learning-guard
npx --no-install pi-learn doctor
```

The Pi package installation and the npm CLI installation are separate: `pi
install` loads the extension in Pi, while `npm install` exposes the `pi-learn`
command to the current project. `pi-learn init` remains available for scripts and
global storage setup but is not needed for normal project-local Pi use.

When installed through npm, use the equivalent `pi-learn` command. Global state is
opt-in:

```bash
pi-learn init --scope global
pi-learn rule list --global
```

## Rule workflow

Rules use a fixed YAML DSL; they cannot contain executable TypeScript, regular
expressions, YAML tags/aliases, or shell programs.

```bash
pi-learn rule validate .pi/learning/rules/example.r1.yaml
pi-learn rule list --state shadow
pi-learn rule explain example-rule
pi-learn rule replay example-rule --session test/replay/example-rule.positive.json
pi-learn shadow report --since 30d --rule example-rule
```

Each promotion replay suite contains
`test/replay/<rule-id>.positive.json` (a violation must be detected) and
`test/replay/<rule-id>.negative.json` (no violation). Set
`expected_violation` explicitly when a fixture needs a different expectation;
promotion executes both fixtures and does not trust a supplied pass flag.

Promotion requires thresholds reconstructed from append-only observations, zero
evaluator errors, successful positive and negative replay assertions, and explicit
approval:

```bash
pi-learn rule promote example-rule \
  --expected-revision 1 \
  --reason "Reviewed shadow and replay evidence" \
  --yes
```

For an exceptional rule backed by exactly one incident, add
`--approve-single-incident`; this is separately captured in the hashed promotion
statistics.
Global rules and pre-tool blocking rules additionally require
`--approve-high-impact` (Pi's interactive command asks for a second confirmation).

False positives can be disputed and active rules can be suspended immediately:

```bash
pi-learn shadow dispute <observation-id>
pi-learn rule suspend example-rule \
  --expected-revision 1 \
  --reason "False positive under investigation"
```

## Incident and reflection workflow

```bash
pi-learn incident add --kind manual \
  --summary "Generated output was stale" \
  --expected "Run npm run gen after schema changes"
pi-learn incident list --status open
pi-learn reflect <incident-id>
```

Automatic reflection is off until `/learn setup` is confirmed. It uses the
currently selected Pi model in a separate, tool-free request. If the selected
model changes, processing pauses until setup is confirmed again. To stop it while
retaining queued incidents, run `/learn critic-off`.

Alternatively import a JSON reflection for strict validation and staging:

```bash
pi-learn reflect <incident-id> --input reflection.json
pi-learn candidate list
```

Invalid or malicious output goes to `.pi/learning/quarantine/`. Knowledge and
skills never modify production files until explicitly applied:

```bash
pi-learn knowledge diff <candidate-id> --target AGENTS.md
pi-learn knowledge apply <candidate-id> --target AGENTS.md
pi-learn skill validate <candidate-id>
pi-learn skill apply <candidate-id> --scope project
```

## Completion modes

- `standard` (default): an active completion violation schedules one corrective
  follow-up per fingerprint, capped per agent run. The original completion message
  may appear briefly.
- `strict`: Pi is instructed to call the terminating `finish_task` tool. The tool
  returns an error until every active completion rule passes. A plain final answer
  that bypasses the tool is detected at `agent_end` and receives a corrective
  follow-up; Pi 0.84.4 has no independent host-level final-message gate.

A DSL `user_approved` requirement is satisfied only in strict mode after the user
confirms `/approve-requirement <approval-id>` in Pi's interactive UI. It is never
implicitly approved in print/non-interactive mode.

## Storage and privacy

Project data lives under `.pi/learning/`; global data lives under
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/learning/`. Incident, observation, transition,
queue, and ledger records are append-only JSONL. Writes use a process lock, fsync,
and atomic rename; an incomplete final JSONL record is quarantined during recovery.

Raw tool output is not stored by default. Incident text is normalized to LF and
redacts common credential assignments, bearer tokens, private keys, configured
secret patterns, and absolute home paths.

The critic receives only the stored incident ID, timestamps, trigger metadata,
status, scope kind, summary, expected result, observed result, and the public
reflection schema/templates. Session/turn IDs, working directories, project and
deduplication fingerprints, configured secret patterns, related incident IDs,
evidence paths, raw tool output, repository files, the Pi conversation, and Pi's
system prompt are not sent by this extension. Provider usage and charges follow
the selected Pi model.

Hook latency and aggregate decisions are stored without raw prompts/tool output or
plain session IDs. Inspect and maintain them with:

```bash
pi-learn metrics report
pi-learn maintenance run          # dry-run
pi-learn maintenance run --apply  # ledger 30d, observations 180d
```

## Development

```bash
npm run typecheck
npm test
npm run check
```

The Pi loader integration test is intentionally slower because it imports Pi's
real resource loader. The pinned API declaration hash and compatibility notes are
in [`docs/pi-api-contract.md`](./docs/pi-api-contract.md).
