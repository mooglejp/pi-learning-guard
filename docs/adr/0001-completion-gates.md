# ADR 0001: Standard and strict completion gates

Status: Accepted for initial implementation

## Decision

The extension defaults to standard completion. A completion violation detected at
`agent_end` schedules at most one corrective follow-up per rule fingerprint and at
most two follow-ups per agent run.

Strict completion is opt-in and requires a terminating `finish_task` custom tool.
Its `tool_call` is the hard enforcement point, so completion is not accepted until
all active completion rules pass.

Pi 0.84.4 does not expose a host-level gate for an ordinary final assistant
message. The extension therefore also detects a missing successful `finish_task`
at `agent_end` and schedules a corrective follow-up. A host embedding that needs
an absolute no-display guarantee must require the tool in its own completion
protocol; the extension alone cannot prevent the first plain message from being
rendered.

## Consequences

- Standard mode works with Pi's ordinary answer flow, but an incorrect completion
  message may be briefly visible before the corrective follow-up.
- Strict mode provides a hard guarantee but changes the agent protocol and must be
  explicitly enabled.
- Rule evaluation remains outside this Pi adapter. Only the adapter may depend on
  Pi event payload types.
