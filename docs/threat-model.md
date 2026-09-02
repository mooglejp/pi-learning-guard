# Threat model

## Assets

- User worktree and commands
- Credentials appearing in prompts, paths, environment, or tool output
- Active rule snapshot and promotion approvals
- Append-only incident, evidence, observation, and transition history

## Trust boundaries

Repository text, prompts, tool output, incident narratives, critic output, YAML,
and imported replay files are untrusted. Schema-valid and policy-valid documents
are data, not executable code. Only normalizers, storage, compiler, evaluator, and
state transition code are trusted to make enforcement decisions.

## Controls

- YAML tags, anchors, aliases, merge keys, prototype keys, unknown schema fields,
  regex operators, absolute paths, traversal, NUL, and symlink escape are rejected.
- Commands are stored as executable plus exact argv. The verifier never executes
  a learned command and never passes a learned string to a shell.
- Candidate rules do not run. Shadow rules cannot block. Active evaluation errors
  fail closed; candidate/shadow errors are observations.
- Global and project rules are both evaluated. A project configuration cannot
  override a global rule, and colliding IDs require explicit namespacing.
- Active rule hashes are compared to an atomic snapshot. A changed active file is
  rejected until reviewed through the revision lifecycle.
- Raw tool output is disabled by default. Secret assignments, bearer tokens,
  private keys, configured patterns, and home paths are redacted before incident
  storage or quarantine.
- Promotion uses revision CAS, evidence thresholds, replay evidence, explicit
  approval, and an append-only transition record.
- Automatic critic calls require per-project interactive consent pinned to the
  selected provider/model. They use a fresh tool-free context and exclude the Pi
  conversation, system prompt, raw tool output, repository files, session ID,
  turn index, working directory, project/deduplication fingerprints, secret
  patterns, related incident IDs, and evidence paths.

## Residual risks

- Extensions execute with the Pi user's permissions. A malicious modification to
  trusted extension source is outside the learned-rule sandbox.
- Pi 0.84.4 cannot hard-gate an ordinary final message. Strict mode hard-gates the
  `finish_task` protocol and follows up when the protocol is bypassed.
- Regexes in privacy configuration are trusted local configuration. They are
  length-limited but can still be computationally expensive; verifier rules do
  not support regex.
- Workspace hashing intentionally skips symlinks, `.git`, `.pi`, large files, and
  configured ignored directories. Git status supplies the independent dirty-tree
  fact when Git is available.
- Approved incident summaries, expected/observed results, trigger metadata,
  timestamps, and incident IDs leave the machine when the configured Pi model is
  remote. Provider retention, billing, and policy still apply.
