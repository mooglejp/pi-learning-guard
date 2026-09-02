# Operations runbook

## Health check

For normal interactive use, run `/learn` in Pi. Use `/learn review` only when the
status reports pending improvements; `/learn pause` disables enforcement for the
current Pi session without changing project configuration.

Run `/learn setup` once to approve automatic reflection with the selected Pi
model. The status reports a model mismatch and pauses calls if Pi later switches
models. `/learn critic-off` disables calls without deleting queued incidents;
`/learn process` retries one queued incident immediately when diagnosing a critic.

The standalone commands below are the advanced diagnostic interface:

```bash
pi-learn doctor
pi-learn status
pi-learn shadow report --since 30d
```

If rule loading fails, the extension reports the error and first loads the newest
hash-valid active snapshot. If no trusted snapshot survives, it retains only the
built-in dirty-worktree destructive-command guard. Inspect quarantine, rule YAML,
and snapshots before restoring enforcement. Emergency suspension can reconstruct
the selected rule from the trusted snapshot even when its YAML was tampered.

## False positive

1. Run `pi-learn shadow dispute <observation-id>` when an observation is known.
2. Otherwise suspend immediately with `pi-learn rule suspend` and a reason.
3. Create a new revision; do not edit active content in place.
4. Replay positive and negative fixtures and return the revision to shadow.

## Corrupt JSONL tail

Readers preserve every complete record, move the final incomplete bytes to a
`.corrupt-<timestamp>` file, and atomically rewrite the valid prefix. Corruption in
the middle of a log is not discarded automatically and requires review.

## Critic outage or invalid output

Pi work continues. Jobs become failed and a redacted diagnostic is written to
`quarantine/`. Fix the selected model or authentication, then enqueue the incident
again and use `/learn process` (or allow the next agent run to process it). Never
copy quarantined output directly into a rule.

## Upgrade

Run `npm install`, `npm run check`, and `pi-learn doctor`. If Pi's declaration hash
differs from `docs/pi-api-contract.md`, update only the Pi adapter and contract
fixtures before enabling enforcement. Evaluator semantic changes require replay of
all active rules before deployment.

## Retention and metrics

The extension applies ledger retention (30 days), observation retention (180
days), and JSONL rotation once when it opens a project. `pi-learn maintenance run`
previews the same work for diagnostics; re-run with `--apply` to execute it
manually. Incident and transition logs are never age-pruned. Use
`pi-learn metrics report` for decision totals and hook latency percentiles; records
contain only a session hash, not prompt or tool output.

## Uninstall

Remove the package with `pi remove` (use `-l` for project settings). Learning data
is intentionally retained under `.pi/learning` or the global agent directory;
archive or remove it separately only after review.
