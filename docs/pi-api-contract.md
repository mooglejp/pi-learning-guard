# Pi API contract baseline

- Package: `@earendil-works/pi-coding-agent`
- Version: `0.84.4`
- Type declaration: `dist/core/extensions/types.d.ts`
- SHA-256: `df559aed28856ebd459fc31caa9706ac2ebcb744b3dd03886a0af557b31acc4e`
- Captured: 2026-08-31

The maintained successor to the design's deprecated
`@mariozechner/pi-coding-agent` dependency is pinned at 0.84.4. Package-specific
types remain confined to `src/adapters/pi-events.ts`, `src/adapters/pi-runtime.ts`,
and `extensions/learner/index.ts`.

The package requires Node `>=22.19.0`. After starting a fresh shell, the
implementation host resolves Node `22.23.2` and Pi `0.84.4`. The real Pi resource
loader successfully loads the TypeScript extension and reports all four expected
handlers; this is covered by `test/integration/pi-loader.test.ts`. A clean,
isolated install check using `PI_CODING_AGENT_DIR`, `pi install -l`,
`pi list --approve`, and the npm-created `pi-learn` binary also succeeds.

## Event coverage

The adapter subscribes to the four design-required events:

1. `before_agent_start`
2. `tool_call`
3. `turn_end`
4. `agent_end`

`test/golden/pi-events.0.84.4.json` is produced through Pi's real `AgentSession`,
resource loader, read tool, and lifecycle dispatcher using Pi's local faux
provider, so it requires no network credential or paid model call. Dynamic
timestamps, faux API instance IDs, and token counts are normalized before the
captured payload is compared with the reviewed golden fixture.
