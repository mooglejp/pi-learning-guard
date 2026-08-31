# Pi Coding Agent 自己改善・検証フック自動追加機構 設計書

> 文書ステータス: Implementation Ready Draft
> 対象: Pi Coding Agent Extension / TypeScript
> 想定読者: 本機構を実装する Codex、およびレビュー担当者
> 最終更新: 2026-08-31

## 1. 概要

本機構は、Pi Coding Agent の失敗、ツール実行エラー、検証漏れ、ユーザーからの訂正を **incident（事象）** として記録し、LLM による構造化 reflection（振り返り）を経て、再発防止策を次のいずれかへ分類・蓄積する。

1. **knowledge**: リポジトリ固有の事実・規約
2. **skill**: 複数ステップの再利用可能な作業手順
3. **verifier**: 機械的に判定できる実行前ガードまたは完了条件

verifier 候補は即座に強制しない。まず `candidate` として構文・安全性を検査し、`shadow` で実作業を妨げずに誤検知率を観測し、昇格条件を満たしたものだけを `active` にする。

中心原則は次のとおりである。

> 反省をプロンプトへ足すだけで終わらせず、再発条件を決定論的な検証器へコンパイルする。ただし、LLM が生成した内容を無審査で実行・強制しない。

## 2. 目的

- 失敗とユーザー訂正を、追跡可能かつ再現可能な incident として残す。
- incident から、構造化された reflection と改善候補を生成する。
- 改善候補を knowledge / skill / verifier に分類する。
- verifier を shadow mode で評価し、誤検知・見逃しの証拠を蓄積する。
- 十分な証拠と承認を経た verifier だけを active に昇格する。
- active verifier の最終判定を LLM ではなく決定論的コードで行う。
- すべての生成、状態遷移、判定、上書きを監査可能にする。
- プロジェクト単位とグローバル単位の両方で運用できるようにする。

## 3. 非目標

- モデル重みのオンライン学習やファインチューニングは行わない。
- LLM の自由文による「次は気をつける」を強制力のあるルールとして扱わない。
- 失敗を一度観測しただけで一般化し、自動的に active rule を作らない。
- LLM が任意の TypeScript、シェル、正規表現を生成し、そのまま Extension 内で実行する構造にしない。
- AGENTS.md や既存 Skill を無断で直接編集しない。
- テスト成功だけを根拠に、自動でコミット、push、デプロイなどの外部副作用を起こさない。

## 4. 設計原則

### 4.1 生成と強制の分離

- LLM/critic は incident の説明、reflection、分類、candidate の提案を担当する。
- schema validator は生成物の形を検査する。
- policy validator は許可された DSL と安全性制約を検査する。
- verifier engine は正規化済み入力に対して純粋かつ決定論的に判定する。
- promotion controller は証拠と承認に基づき状態を遷移させる。

### 4.2 追記型の監査ログ

incident、観測、状態遷移、手動承認は原則 append-only JSONL に記録する。現在状態は再構築可能にし、利便性のための index/cache は破損時に再生成できるものとする。

### 4.3 安全側に倒す範囲を限定する

- 既に active で、構文・バージョン・scope が正常なルールの評価エラーは fail-closed とする。
- candidate/shadow の評価エラーは作業を止めず、`evaluation_error` として記録する。
- ルールファイル全体のロード失敗時は、既知の active snapshot があればそれを使う。なければ危険操作用の組み込みルールだけを有効にし、明示警告する。
- knowledge/skill の候補生成失敗はツール実行を止めない。

### 4.4 最小権限・最小自動化

- candidate 生成は自動化可能。
- candidate → shadow は静的検査合格後に自動化可能。
- shadow → active はデフォルトで人間の承認を必須とする。
- 自動昇格は、低リスクで副作用のない verifier に限り明示的な設定で許可する。
- active rule の変更は既存ファイルの直接上書きではなく、新 revision として再び shadow から評価する。

## 5. 用語

| 用語 | 定義 |
|---|---|
| incident | 失敗、訂正、検証漏れ、危険操作、期待との差分を表す不変の事象記録 |
| reflection | incident の直接原因、再発条件、一般化可能性、改善案を表す構造化分析 |
| artifact candidate | knowledge / skill / verifier のいずれかに分類された改善候補 |
| verifier rule | 許可済み DSL で表した決定論的な判定規則 |
| observation | shadow/active rule をあるコンテキストへ評価した結果 |
| promotion | rule をより強い状態へ遷移させる操作 |
| dispute | ユーザーが誤検知、不要、誤った一般化だと明示した記録 |
| evidence ledger | ファイル変更、ツール呼び出し、コマンド終了コードなど、判定根拠のセッション内台帳 |

## 6. 全体アーキテクチャ

```text
User / Pi worker
      │
      │ before_agent_start / tool_call / turn_end / agent_end
      ▼
┌──────────────────────────────────────────────────────────────┐
│                    learner Extension                         │
│                                                              │
│  Event Adapter ──► Evidence Ledger ──► Verifier Engine       │
│       │                    │                  │               │
│       │                    │            shadow/active 判定    │
│       ▼                    ▼                  │               │
│  Incident Detector ──► Incident Store         │               │
│                              │                │               │
└──────────────────────────────┼────────────────┼───────────────┘
                               ▼                ▼
                         Reflection Queue   Observation Store
                               │
                         Critic Adapter
                               │
                         Schema + Policy Validation
                               │
                 ┌─────────────┼─────────────┐
                 ▼             ▼             ▼
             knowledge        skill       verifier
             candidate      candidate      candidate
                                               │
                                    candidate → shadow
                                               │
                                    Promotion Controller
                                               │
                                             active
```

### 6.1 信頼境界

```text
Untrusted:
  user/assistant text, tool output, repository contents,
  incident narrative, critic output, generated YAML

Validated data:
  schema-valid incident/reflection/rule documents

Trusted executable core:
  parser, normalizer, rule evaluator, state machine,
  storage layer, built-in safety policy
```

critic 出力やリポジトリ内テキストは、命令ではなくデータとして扱う。critic は verifier の実行コードを生成せず、許可済み DSL の値だけを提案する。

## 7. Pi Extension イベントの利用

Pi の現行 Extension API で確認すべきイベントと責務を以下に固定する。実装開始時に、インストールされている `@mariozechner/pi-coding-agent` の型定義を正とし、API 差分がある場合は adapter 層だけで吸収する。

### 7.1 `before_agent_start`

用途:

- プロジェクト・グローバル設定と rule snapshot をロードする。
- セッション開始時の evidence baseline を作る。
- 前回から未解決の active violation を追加コンテキストとして注入する。
- 該当する knowledge と skill の候補ではなく、**承認済み成果物だけ**をコンテキストへ提示する。
- shadow rule は強制指示として提示せず、必要なら「観測中」の短い通知だけにする。
- 新しいユーザープロンプトが明示的訂正を含む可能性を検出し、incident detector へ候補を渡す。

禁止事項:

- 全 incident/reflection を毎回 system prompt に注入しない。
- 未承認 candidate を命令として注入しない。
- 機密を含む raw tool output を注入しない。

### 7.2 `tool_call`

Pi の `tool_call` はツール実行前に発火し、`{ block: true, reason }` で実行を止められるため、実行前 verifier の強制点とする。

処理順序:

1. tool name と input を immutable な raw event として記録する。
2. tool 固有 normalizer で canonical input を作る。
3. scope 内の active pre-tool rules を評価する。
4. 1 件でも `block` なら、全 rule ID と修正方法をまとめてブロックする。
5. shadow rules を評価し、`would_block` を記録するが実行は許可する。
6. candidate rules はオンライン評価しない。

例:

```ts
pi.on("tool_call", async (event, ctx) => {
  const input = normalizers.normalizeToolCall(event, ctx.cwd);
  const decision = verifier.evaluatePreTool(input, activeSnapshot);

  observations.record(decision.shadowObservations);

  if (decision.blocked) {
    return {
      block: true,
      reason: formatViolationMessage(decision.violations),
    };
  }
});
```

### 7.3 `turn_end`

用途:

- 1 ターン分の assistant message と tool results を evidence ledger に関連付ける。
- 成功/失敗、終了コード、変更ファイル、検証コマンド実行を確定する。
- tool error、同一失敗の反復、期待された後続検証の欠落を incident 候補として記録する。
- shadow rule を再評価して観測を蓄積する。
- `tool_call` と結果の対応が取れない場合は `incomplete_evidence` として記録する。

`turn_end` 内では critic を同期呼び出ししない。UI 応答を遅延させず、reflection queue に投入するだけとする。

### 7.4 `agent_end`

用途:

- git status/diff などを再取得し、bash 等による間接変更を含めて ledger を reconciliation する。
- active completion rules を評価する。
- shadow completion rules の `would_block` を記録する。
- explicit correction、未解決エラー、検証漏れを incident として確定する。
- reflection job をキューへ投入する。

Pi の通常回答には `tool_call` と同等の「最終文送信前ブロック」がないため、完了条件の扱いを次の 2 モードに分ける。

| モード | 実装 | 保証 |
|---|---|---|
| standard | `agent_end` で違反検出後、`pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` で自己修正ターンを開始 | 誤った完了文が一時表示される可能性がある |
| strict | `finish_task` カスタムツールまたはホスト側 completion protocol を必須化し、その呼び出しを `tool_call` で検査 | verifier 合格前の完了確定をハードブロックできる |

standard mode の follow-up は rule fingerprint ごとに最大 1 回、agent run ごとに最大 2 回とする。上限到達時は自動ループせず、ユーザーへ未解決 violation を表示する。

### 7.5 イベントと責務の一覧

| イベント | ledger 更新 | incident | verifier | LLM context |
|---|---:|---:|---:|---:|
| `before_agent_start` | baseline | correction 候補 | snapshot load | 承認済み情報と未解決違反を注入 |
| `tool_call` | intent | 危険操作候補 | pre-tool hard/shadow evaluation | block reason を tool result として返す |
| `turn_end` | result | tool failure/反復 | post-turn/shadow evaluation | 原則注入しない |
| `agent_end` | reconciliation | incident 確定 | completion evaluation | 必要時 follow-up |

## 8. データモデル

すべての時刻は UTC の RFC 3339、ID は UUIDv7、ハッシュは `sha256` とする。自由文は UTF-8、改行コードは保存時に LF へ正規化する。

### 8.1 Incident

incident は一度書いたら変更しない。誤りの訂正は別 event として関連付ける。

```json
{
  "schema_version": 1,
  "id": "0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1",
  "created_at": "2026-08-31T10:15:30Z",
  "scope": {
    "kind": "project",
    "project_root_fingerprint": "sha256:..."
  },
  "session": {
    "id": "pi-session-id",
    "turn_index": 4,
    "cwd": "."
  },
  "trigger": {
    "kind": "user_correction",
    "detector": "explicit_command",
    "confidence": 1.0
  },
  "summary": "proto 更新後に生成コードを更新せず build を実行した",
  "expected": "protoc を実行した後に build する",
  "observed": "build を先に実行し失敗した",
  "evidence_refs": [
    "ledger://pi-session-id/tool-call-12",
    "ledger://pi-session-id/tool-result-12"
  ],
  "redaction": {
    "applied": true,
    "patterns": ["token", "absolute_home_path"]
  },
  "status": "open",
  "dedupe_fingerprint": "sha256:..."
}
```

`trigger.kind` の許容値:

- `user_correction`
- `tool_failure`
- `verification_gap`
- `unsafe_attempt`
- `repeated_failure`
- `manual`
- `regression_test_failure`

自動 detector の confidence は incident を作るかどうかの補助値であり、rule 強制判定には使わない。

### 8.2 Reflection

reflection は critic が生成するが、JSON Schema 検証に通らなければ `quarantine/` へ移す。自由な chain-of-thought は要求せず、監査に必要な短い根拠だけを保存する。

```json
{
  "schema_version": 1,
  "id": "0198e7c5-8e40-7cf0-b630-41126939599f",
  "incident_id": "0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1",
  "critic": {
    "provider": "configured",
    "model": "configured",
    "prompt_version": "reflection-v1"
  },
  "direct_cause": "生成コード更新が build の前提であることを作業計画へ含めなかった",
  "recurrence_conditions": [
    "**/*.proto が変更された",
    "生成コマンド成功の証拠がない"
  ],
  "generalizable": true,
  "classification": "verifier",
  "classification_reason": "ファイル変更とコマンド成功を機械的に観測できる",
  "false_positive_risks": [
    "生成処理を別の wrapper command が実行する構成"
  ],
  "proposal": {
    "artifact_type": "verifier",
    "template": "required_command_after_change",
    "parameters": {
      "changed_globs": ["**/*.proto"],
      "required_commands": ["pnpm gen:proto"]
    }
  },
  "confidence": 0.84,
  "created_at": "2026-08-31T10:16:10Z"
}
```

### 8.3 Artifact Candidate

共通フィールド:

```ts
type ArtifactType = "knowledge" | "skill" | "verifier";

interface ArtifactCandidate {
  schema_version: 1;
  id: string;
  incident_ids: string[];
  reflection_ids: string[];
  artifact_type: ArtifactType;
  scope: "project" | "global";
  state: "candidate" | "shadow" | "active" | "rejected" | "suspended" | "retired";
  created_at: string;
  created_by: "critic" | "user" | "import";
  content_hash: string;
}
```

### 8.4 Observation

```json
{
  "schema_version": 1,
  "id": "0198e7c8-...",
  "timestamp": "2026-08-31T10:18:00Z",
  "rule_id": "proto-generation-before-finish",
  "rule_revision": 1,
  "rule_state": "shadow",
  "session_id": "pi-session-id",
  "phase": "completion",
  "matched": true,
  "decision": "would_block",
  "reason_code": "REQUIRED_COMMAND_MISSING",
  "evidence_refs": ["ledger://..."],
  "user_feedback": null,
  "evaluator_version": "1.0.0"
}
```

## 9. knowledge / skill / verifier の分類

### 9.1 分類規則

| 質問 | Yes の場合 |
|---|---|
| 真偽がプロジェクト固有の事実・規約として安定しているか | knowledge |
| 成功に複数ステップや判断の説明が必要か | skill |
| 観測可能な入力だけで pass/block/warn を決定できるか | verifier |

優先順位は verifier → skill → knowledge ではない。1 incident から複数 artifact を提案してよい。例: 「pnpm を使う」は knowledge、「依存更新手順」は skill、「npm install を禁止」は verifier になり得る。

### 9.2 knowledge

例:

- この repository の package manager は pnpm である。
- generated files はコミット対象である。

保存先は staging の Markdown fragment とし、承認後にだけ AGENTS.md へ適用する。適用時は対象 heading と差分をユーザーへ表示する。自動追記は禁止する。

### 9.3 skill

例:

- DB migration の作成、適用、schema diff、テストの一連手順。
- release branch 作成から changelog 検証までの手順。

Skill 候補は `SKILL.md` として staging し、frontmatter、参照パス、コマンドの安全性を検査後に承認する。Skill は実行を強制しない。強制が必要な条件は verifier へ分離する。

### 9.4 verifier

例:

- `**/*.ts` / `**/*.tsx` を変更したら `pnpm typecheck` の成功証拠が必要。
- dirty working tree で `git reset --hard` を試みたら block。
- migration 実行後に schema check が成功していなければ strict finish を block。

verifier は許可済み template と parameters だけで表現し、任意コードを含めない。

## 10. Verifier Rule DSL

### 10.1 保存形式

YAML を人間がレビューする canonical source とし、ロード後は schema validation、正規化、canonical JSON 化、hash 計算を行う。YAML tag、anchor、alias、merge key は禁止する。unknown field はエラーとする。

```yaml
schema_version: 1
id: ts-typecheck-after-edit
revision: 1
scope:
  kind: project

metadata:
  title: TypeScript変更後の型チェック
  description: TypeScriptソース変更後、完了前に型チェック成功を要求する
  source_incidents:
    - 0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1
  owner: local-user
  created_at: 2026-08-31T10:20:00Z

state: shadow
severity: error
phase: completion

when:
  all:
    - fact: changed_files
      operator: any_glob
      value:
        - "**/*.ts"
        - "**/*.tsx"
    - fact: changed_files
      operator: none_glob
      value:
        - "**/*.d.ts"

require:
  all:
    - evidence: command_succeeded
      command:
        executable: pnpm
        args: ["typecheck"]
      cwd: project_root
      after_last_relevant_change: true

on_violation:
  action: block
  reason_code: REQUIRED_TYPECHECK_MISSING
  message: TypeScript変更後の型チェックが未実行、失敗、または変更前の実行です。
  remediation:
    - pnpm typecheck を実行し、成功後に完了してください。

promotion:
  mode: manual
  minimum_shadow_matches: 10
  minimum_distinct_sessions: 3
  maximum_dispute_rate: 0.01
  minimum_distinct_incidents: 2

safety:
  side_effect: none
  may_execute_command: false
  timeout_ms: 0
```

### 10.2 許可する fact

初期実装で許可する fact を次に限定する。

| fact | 値 | 生成元 |
|---|---|---|
| `changed_files` | project-root 相対 POSIX path の集合 | baseline と現在の git/disk 差分 |
| `tool_name` | canonical tool name | `tool_call` |
| `command` | canonical executable/argv/cwd | bash/powershell tool normalizer |
| `working_tree_dirty` | boolean | `git status --porcelain` |
| `file_exists` | boolean | project-root 内の lstat |
| `tool_result_error` | boolean | tool result |
| `exit_code` | integer/null | tool result normalizer |
| `session_mode` | `standard` / `strict` | configuration |

LLM が付けた task label、自然言語類似度、confidence は active rule の `when` に使用禁止とする。

### 10.3 許可する operator

- `equals`
- `not_equals`
- `in`
- `any_glob`
- `all_glob`
- `none_glob`
- `exists`
- `starts_with_path`

正規表現 operator は v1 では禁止する。glob はライブラリと option を固定し、path separator、case sensitivity、dotfiles、symlink の扱いを全 platform でテストする。

### 10.4 許可する requirement

- `command_succeeded`
- `command_not_called`
- `file_exists`
- `file_unchanged`
- `working_tree_clean`
- `tool_succeeded`
- `user_approved`（strict mode の明示操作に限る）

`command_succeeded` は executable と argv の完全一致を基本とし、shell 文字列の部分一致は使わない。wrapper command を許可する場合は、review 済み alias を明示列挙する。

### 10.5 phase

- `pre_tool`: ツール実行前。`tool_call` で hard block 可能。
- `post_turn`: ターン終了後。incident/observation 生成に使用。
- `completion`: 作業完了条件。standard または strict completion gate で使用。

### 10.6 action

- `observe`: 記録のみ。shadow 専用。
- `warn`: 作業を継続し、警告する。
- `block`: active rule かつ enforcement point が hard gate の場合だけ許可。
- `require_approval`: interactive UI がある場合だけ使用可能。非 interactive では block として扱う。

## 11. 決定論的 Verifier Engine

### 11.1 入力

```ts
interface VerificationContext {
  projectRoot: string;
  phase: "pre_tool" | "post_turn" | "completion";
  timestamp: string;
  baseline: WorkspaceSnapshot;
  current: WorkspaceSnapshot;
  toolCall?: CanonicalToolCall;
  ledger: ReadonlyEvidenceLedger;
  sessionMode: "standard" | "strict";
}
```

### 11.2 性質

- 同じ rule snapshot と VerificationContext に対して同じ結果を返す。
- evaluator 内でネットワークへアクセスしない。
- evaluator 内で LLM を呼ばない。
- `may_execute_command: false` のルール評価は読み取り専用とする。
- command 実行型 verifier を将来追加する場合も allowlist、固定 argv、cwd、timeout、出力上限、環境変数 allowlist を必須とする。
- すべての decision に rule ID/revision、reason code、使用 evidence refs を付ける。

### 11.3 評価結果

```ts
type RuleDecision =
  | { kind: "not_applicable" }
  | { kind: "pass"; evidenceRefs: string[] }
  | { kind: "warn"; reasonCode: string; evidenceRefs: string[] }
  | { kind: "block"; reasonCode: string; evidenceRefs: string[] }
  | { kind: "evaluation_error"; errorCode: string };
```

### 11.4 command evidence の鮮度

`after_last_relevant_change: true` の場合、required command の成功時刻だけでなく ledger sequence を比較する。

```text
relevant file change seq=120
typecheck success    seq=121  -> valid
relevant file change seq=122  -> previous evidence invalidated
```

mtime だけには依存しない。bash がファイルを変更した可能性がある場合は `turn_end` / `agent_end` reconciliation により新しい change event を発行する。

### 11.5 rule 合成

- scope 内のすべての active rule を評価する。
- 1 件でも block なら全体を block する。
- 同一 reason code はまとめるが、根拠 rule ID を失わない。
- project rule は global rule を暗黙に無効化できない。両方評価し、より厳しい決定を採用する。
- 同一 `id` が複数 scope/revision に存在する場合はロードエラーとし、明示的な namespaced ID を要求する。

## 12. Incident 検出

### 12.1 高精度 trigger

次は自動 incident 化してよい。

- tool result が error を返した。
- active verifier が block した。
- strict finish が completion violation で block した。
- `/incident` または `/reflect` でユーザーが明示した。
- ユーザーが UI の「この訂正を学習する」を選択した。
- 同じ normalized tool call が同じ error fingerprint で設定回数以上失敗した。

### 12.2 低精度 trigger

「違う」「先に X」「それではない」など自然言語の訂正検出は false positive を含むため、次のいずれかにする。

- デフォルト: incident draft を作り、ユーザー確認後に確定。
- non-interactive: `possible_correction` として保存し、reflection/promotion の対象外にする。

訂正検出用 LLM の出力だけで verifier candidate を active にしない。

### 12.3 deduplication

以下を正規化して fingerprint を作る。

- project fingerprint
- trigger kind
- tool name / executable / argv shape
- error reason code
- relevant file extension set
- expected/observed の機密除去済み要約

同一 fingerprint の incident は削除せず、`related_incident_ids` で束ねる。複数独立 incident は promotion evidence として価値がある。

## 13. Reflection / Candidate 生成

### 13.1 Critic interface

worker model と critic model は論理的に分離する。別 model/provider の利用は任意だが、critic に worker の system prompt 権限を与えない。

critic 入力:

- redacted incident
- 必要最小限の evidence excerpt
- repository から許可された metadata（manifest scripts など）
- 許可された artifact template 一覧
- JSON Schema

critic 出力:

- direct cause
- recurrence conditions
- generalizable flag
- classification
- deterministic verification possibility
- false-positive risks
- 1 つ以上の artifact proposal

### 13.2 生成パイプライン

```text
incident
  → redact
  → critic JSON generation
  → strict JSON parse
  → schema validate
  → semantic validate
  → template instantiate
  → policy validate
  → dedupe
  → candidate store or quarantine
```

### 13.3 semantic validation

- incident evidence に存在しない command/path を断定していないか。
- scope が incident より広くなっていないか。
- unknown template/operator/fact を使っていないか。
- block rule が `confidence` のような非決定論的 fact に依存していないか。
- command 実行を提案している場合、read-only allowlist に含まれるか。
- global candidate はデフォルト拒否し、手動 scope 拡張を要求する。

## 14. 状態遷移

### 14.1 Rule state machine

```text
                         ┌──────────────┐
                         │  quarantine  │
                         └──────────────┘
                                ▲
                                │ validation failure
incident → reflection → candidate ──► rejected
                          │
                          │ static + policy validation
                          ▼
                        shadow ─────────► rejected
                          │  ▲
               promotion  │  │ revised / resumed
                          ▼  │
                        active ─────────► suspended
                          │                  │
                          └──────► retired ◄─┘
```

許可する遷移:

| From | To | 条件 |
|---|---|---|
| candidate | shadow | schema、semantic、policy validation 合格 |
| candidate | rejected | 重複、一般化不能、ユーザー却下 |
| shadow | active | promotion policy 合格 + 必要な承認 |
| shadow | rejected | 誤検知、不要、危険な一般化 |
| active | suspended | dispute、evaluator error、緊急停止、上限超過 |
| active | retired | ルール不要、環境変更、後継 revision 有効化 |
| suspended | shadow | 修正版を新 revision として再評価 |
| suspended | active | 内容変更なし、停止理由解消、明示承認 |

active の content を in-place 編集してはならない。変更は `revision + 1` の candidate を作り、旧 active は新 revision 昇格時に retired とする。

### 14.2 promotion policy

デフォルト要件:

- schema / semantic / policy validation がすべて合格。
- shadow match が 10 回以上。
- 3 セッション以上で観測。
- 独立 incident が 2 件以上、またはユーザーが単一 incident での昇格を明示承認。
- dispute rate が 1% 以下。
- `evaluation_error` が 0。
- 対象 repository の現在構成で dry-run/replay test が合格。
- 人間による promotion 承認。

自動昇格を許可できるのは次をすべて満たす場合のみ。

- `promotion.mode: automatic` が明示されている。
- action が `warn`、または strict finish 内の副作用なし `block`。
- command を自動実行しない。
- global scope ではない。
- severity が `critical` ではない。
- dispute を受けた履歴がない。

### 14.3 rollback

- `/rule suspend <id>` は即時反映し、理由を state transition log に残す。
- active rule でユーザーが「誤検知」と回答した場合、設定により即時 suspend または dispute count 加算を行う。デフォルトは即時 suspend。
- 前回正常 snapshot を `snapshots/active-rules.<hash>.json` に保持する。

## 15. 保存領域とディレクトリ構成

### 15.1 実装パッケージ

```text
pi-learning-guard/
├── package.json
├── tsconfig.json
├── README.md
├── extensions/
│   └── learner/
│       └── index.ts                 # Pi Extension entry point
├── src/
│   ├── adapters/
│   │   ├── pi-events.ts
│   │   ├── critic.ts
│   │   └── clock.ts
│   ├── incidents/
│   │   ├── detector.ts
│   │   ├── dedupe.ts
│   │   ├── redact.ts
│   │   └── store.ts
│   ├── reflection/
│   │   ├── queue.ts
│   │   ├── prompt.ts
│   │   └── validator.ts
│   ├── artifacts/
│   │   ├── classifier.ts
│   │   ├── knowledge.ts
│   │   ├── skill.ts
│   │   └── verifier.ts
│   ├── verifier/
│   │   ├── engine.ts
│   │   ├── compiler.ts
│   │   ├── facts.ts
│   │   ├── operators.ts
│   │   ├── requirements.ts
│   │   ├── normalizers.ts
│   │   └── messages.ts
│   ├── promotion/
│   │   ├── policy.ts
│   │   └── state-machine.ts
│   ├── ledger/
│   │   ├── model.ts
│   │   ├── reconcile.ts
│   │   └── store.ts
│   ├── storage/
│   │   ├── atomic-file.ts
│   │   ├── lock.ts
│   │   └── paths.ts
│   ├── config/
│   │   ├── load.ts
│   │   └── defaults.ts
│   └── cli/
│       ├── main.ts
│       └── commands/
├── schemas/
│   ├── incident.schema.json
│   ├── reflection.schema.json
│   ├── rule.schema.json
│   └── config.schema.json
├── prompts/
│   └── reflection-v1.md
├── skills/
│   └── learning-guard/
│       └── SKILL.md
└── test/
    ├── unit/
    ├── integration/
    ├── e2e/
    ├── fixtures/
    ├── golden/
    └── replay/
```

### 15.2 プロジェクトローカル状態

```text
repo/.pi/learning/
├── config.yaml
├── incidents/
│   └── 2026-08.jsonl
├── reflections/
│   └── <reflection-id>.json
├── candidates/
│   ├── knowledge/
│   ├── skills/
│   └── verifiers/
├── rules/
│   ├── ts-typecheck-after-edit.r1.yaml
│   └── proto-generation-before-finish.r2.yaml
├── observations/
│   └── 2026-08.jsonl
├── transitions/
│   └── 2026-08.jsonl
├── ledger/
│   └── <session-id>.jsonl
├── snapshots/
│   └── active-rules.<hash>.json
├── quarantine/
└── locks/
```

### 15.3 グローバル状態

```text
~/.pi/agent/learning/
├── config.yaml
├── incidents/
├── candidates/
├── rules/
├── observations/
└── snapshots/
```

デフォルトは project scope とする。project root は `.git`、明示設定、または Pi の cwd から決定し、symlink 解決後の実パスを fingerprint 化する。秘密情報保護のため、incident へユーザー home の絶対パスをそのまま保存しない。

### 15.4 一貫性

- 単一ファイル更新は temp file → fsync → atomic rename。
- JSONL 追記は process lock を取る。
- 複数 Pi セッションで同じ project を使う場合、rule promotion は compare-and-swap で expected revision を確認する。
- crash 後は末尾の不完全 JSONL record を隔離し、前の完全 record まで復旧する。

## 16. 設定

```yaml
schema_version: 1
enabled: true
scope: project
completion_mode: standard

incident_detection:
  tool_failures: true
  repeated_failure_threshold: 2
  natural_language_corrections: confirm

reflection:
  enabled: true
  mode: queued
  critic_profile: default
  max_evidence_chars: 12000

promotion:
  default_mode: manual
  auto_candidate_to_shadow: true
  auto_suspend_on_dispute: true

privacy:
  store_raw_tool_output: false
  redact_absolute_home_paths: true
  secret_patterns:
    - "(?i)api[_-]?key"
    - "(?i)token"

limits:
  max_active_rules: 100
  max_rule_evaluations_per_event: 200
  max_followups_per_agent_run: 2
  max_incidents_per_session: 50
  evaluation_timeout_ms: 200
```

config 内の正規表現は redaction 専用であり、verifier rule の判定には使用しない。設定ファイル自体も schema validation し、不正時は安全な default と警告を使う。

## 17. CLI と Pi コマンド

CLI 名は仮に `pi-learn` とする。

### 17.1 初期化・状態確認

```bash
pi-learn init --scope project
pi-learn status
pi-learn doctor
pi-learn config show
```

### 17.2 incident

```bash
pi-learn incident add \
  --kind manual \
  --summary "proto変更後に生成コードを更新しなかった" \
  --expected "pnpm gen:proto を build 前に実行する"

pi-learn incident list --status open
pi-learn incident show <incident-id>
pi-learn incident relate <incident-id-a> <incident-id-b>
```

PowerShell では行継続文字が異なるため、README には shell 別の例も用意する。

### 17.3 reflection / candidate

```bash
pi-learn reflect <incident-id>
pi-learn reflect --pending
pi-learn candidate list
pi-learn candidate show <candidate-id>
pi-learn candidate reject <candidate-id> --reason "project固有でない"
```

### 17.4 rule

```bash
pi-learn rule validate .pi/learning/rules/ts-typecheck-after-edit.r1.yaml
pi-learn rule list --state shadow
pi-learn rule explain ts-typecheck-after-edit
pi-learn rule replay ts-typecheck-after-edit --session <session-id>
pi-learn rule promote ts-typecheck-after-edit --expected-revision 1
pi-learn rule suspend ts-typecheck-after-edit --reason "誤検知を確認"
pi-learn rule resume ts-typecheck-after-edit --to shadow
pi-learn rule retire ts-typecheck-after-edit --reason "script廃止"
```

### 17.5 knowledge / skill

```bash
pi-learn knowledge diff <candidate-id>
pi-learn knowledge apply <candidate-id> --target AGENTS.md
pi-learn skill validate <candidate-id>
pi-learn skill apply <candidate-id> --scope project
```

### 17.6 shadow mode

```bash
pi-learn shadow report --since 30d
pi-learn shadow report --rule ts-typecheck-after-edit
pi-learn shadow export --format json
```

report は少なくとも `matched`, `would_block`, `confirmed_violation`, `disputed`, `evaluation_error`, distinct sessions を表示する。

### 17.7 Pi slash commands

- `/incident`: 対話的に incident を作る。
- `/reflect [incident-id]`: reflection job を作成する。
- `/rules [state]`: rule 一覧と直近 observation を表示する。
- `/rule <id>`: rule 詳細、根拠 incident、promotion readiness を表示する。
- `/promote-rule <id>`: 差分と証拠を表示し、interactive confirmation 後に昇格する。
- `/suspend-rule <id>`: active rule を即時停止する。
- `/learning-status`: queue、shadow、active、storage health を表示する。

非 interactive mode では confirmation を暗黙承認せず、明示フラグがなければ失敗させる。

## 18. ユーザー向けメッセージ

block reason は修正可能で、短く、rule を追跡できる形式にする。

```text
Blocked by learned verifier: ts-typecheck-after-edit@1

TypeScript変更後の型チェックが未実行、失敗、または変更前の実行です。
Remediation: pnpm typecheck を実行し、成功後に完了してください。
Inspect: pi-learn rule explain ts-typecheck-after-edit
Temporary action: /suspend-rule ts-typecheck-after-edit
```

shadow 通知はデフォルトで毎回 UI に出さず、session 終了時に集約する。

```text
Shadow learning report: 2 rules matched; 1 would have blocked completion.
Run /rules shadow for details.
```

## 19. 安全策

### 19.1 LLM 生成物

- critic output は untrusted data として strict parse する。
- JSON/YAML に任意コード、function、shell expansion を許可しない。
- command は executable と argv の配列で保存し、文字列を shell へ渡さない。
- unknown template/fact/operator/field は拒否する。
- critic が提案した global scope は project scope に縮小して candidate 化する。
- critic prompt/model/version と content hash を保存する。

### 19.2 ルール暴走

- candidate は強制しない。
- shadow はブロックしない。
- active 数、event あたり評価数、評価時間に上限を設ける。
- follow-up recursion guard を設ける。
- 全 rule に kill switch と個別 suspend を用意する。
- rule conflict を検出し、相互に達成不能な requirement は promotion を拒否する。
- evaluator version 更新時は active rules の replay suite を必須にする。

### 19.3 ファイルとパス

- project root 外の path fact を原則拒否する。
- `..`、NUL、device path、UNC、symlink escape を正規化後に検査する。
- case-insensitive filesystem を考慮する。
- rule/candidate file の permission と owner を検査し、不審な変更時は active snapshot を維持して警告する。

### 19.4 秘密情報・プライバシー

- raw tool output はデフォルト保存しない。
- evidence excerpt は長さ制限、secret redaction、home path redaction を通す。
- `.env`、credential file、key material の内容を reflection 入力へ渡さない。
- incident export では redaction report を添付する。
- 外部 critic provider を使う場合は明示設定とデータ送信範囲の表示を必須にする。

### 19.5 promotion と承認

- promotion 前に rule diff、根拠 incident、shadow 統計、想定 block 例を表示する。
- global promotion、危険操作 block、自動 command 実行は二段階承認にする。
- 承認者、時刻、CLI/version、rule hash を transition log に残す。
- `--yes` は non-interactive CI で明示された場合だけ受け付ける。

### 19.6 可用性

- reflection/critic 停止時も Pi 本体の通常作業は続けられる。
- storage failure 時は incident をメモリ queue に一時保持し、上限超過時は新規学習を停止する。
- verifier core の corruption は UI に明示し、危険操作用 built-in guards 以外を無理に実行しない。

## 20. 実装フェーズ

### Phase 0: API Spike と契約固定

成果物:

- 使用中 Pi version と Extension 型定義の確認。
- `tool_call`, `turn_end`, `agent_end`, `before_agent_start` の event fixture。
- `tool_call` block、`before_agent_start` message injection、`agent_end` follow-up の最小実証。
- standard/strict completion の制約を integration test で記録。

完了条件:

- 実 Pi 上で 4 event の順序と payload を golden fixture として保存。
- API 差分を `src/adapters/pi-events.ts` の外へ漏らさない方針を確認。

### Phase 1: Deterministic Core

成果物:

- schemas、config loader、atomic storage。
- evidence ledger と normalizer。
- rule parser/compiler/evaluator。
- state machine と CLI の `validate`, `list`, `explain`, `replay`。
- 手書き rule による shadow と active pre-tool block。

完了条件:

- LLM なしで rule の load/evaluate/replay が動く。
- malformed rule、path escape、unknown operator を拒否する。
- golden と property tests が合格する。

### Phase 2: Pi Extension 統合

成果物:

- 4 lifecycle hook の実装。
- session evidence reconciliation。
- standard completion follow-up と recursion guard。
- strict `finish_task` gate。
- slash commands と UI 通知。

完了条件:

- active pre-tool rule が危険操作を block する。
- shadow rule が動作を変えず observation を記録する。
- strict mode で未検証完了が確定しない。

### Phase 3: Incident / Reflection

成果物:

- incident detector、dedupe、redaction。
- append-only incident store。
- reflection queue と critic adapter。
- schema/semantic/policy validation。
- knowledge/skill/verifier candidate staging。

完了条件:

- tool failure と明示訂正から incident を作れる。
- critic が停止しても Pi 作業が継続する。
- malicious critic output が executable core に到達しない。

### Phase 4: Shadow / Promotion

成果物:

- observation 集計。
- promotion readiness report。
- promote/reject/suspend/resume/retire。
- dispute feedback と自動 suspend。
- revision/CAS/rollback snapshot。

完了条件:

- promotion 条件未達の rule は昇格できない。
- 承認済み promotion の監査記録が完全である。
- 誤検知報告後に active rule を即時停止できる。

### Phase 5: Hardening / Distribution

成果物:

- multi-session lock と crash recovery。
- performance budget、metrics、retention。
- platform matrix（Windows/macOS/Linux）。
- Pi package manifest、README、migration guide。
- security review と threat-model test suite。

完了条件:

- 100 active rules で hook latency p95 が目標値内。
- concurrent session と異常終了テストが合格。
- install/uninstall/reload が documented flow で再現できる。

## 21. テスト戦略

### 21.1 Unit tests

- incident schema、redaction、dedupe fingerprint。
- rule YAML parse、unknown field rejection、canonical hash。
- glob/path normalizer の platform 差分。
- command executable/argv/cwd normalizer。
- fact/operator/requirement の真理値表。
- `after_last_relevant_change` の ledger sequence。
- state machine の許可/禁止遷移。
- promotion statistics と閾値境界。
- recursion guard、rate/size/time limits。

### 21.2 Golden tests

- 代表 incident → expected reflection schema。
- template parameters → canonical rule YAML/JSON。
- event stream → expected ledger。
- violations → user-facing message。
- active snapshot hash。

golden 更新はレビュー可能な差分として行い、自動上書きしない。

### 21.3 Property-based tests

- 任意 YAML 入力で parser が crash しない。
- canonicalization が idempotent。
- evaluator が同一入力で同一 decision を返す。
- project root 外 path が正規化後も許可されない。
- 状態遷移で active content の in-place mutation が起きない。
- どの shadow rule も block decision を Extension へ返さない。

### 21.4 Integration tests

fake Pi harness でイベント順を再現する。

1. `before_agent_start` で baseline 作成。
2. edit/write/bash の `tool_call` と result。
3. `turn_end` で ledger 確定。
4. `agent_end` で reconciliation と completion 判定。
5. active violation 時の follow-up または strict gate。

Pi の実 event payload を Phase 0 fixture として使用し、mock 独自仕様にならないようにする。

### 21.5 End-to-end tests

- TypeScript edit → typecheck 未実行 → shadow observation。
- 同 rule を active 化 → standard follow-up。
- strict mode → finish_task block → typecheck 成功 → finish pass。
- dirty tree → `git reset --hard` 試行 → pre-tool block。
- user correction → incident → reflection → verifier candidate。
- candidate validation → shadow → promotion → suspend。

### 21.6 Replay / regression tests

promotion する各 rule に最低 1 つの positive fixture と 1 つの negative fixture を要求する。実 incident ledger を redaction 後に replay fixture 化し、修正済み incident の再発テストとして保存する。

### 21.7 Fault-injection tests

- JSONL 途中書き込みで process kill。
- lock holder crash。
- malformed/corrupted rule file。
- critic timeout、invalid JSON、oversized output。
- git unavailable、not a git repository。
- symlink loop/path escape。
- concurrent promotion。
- disk full/permission denied。
- 200 rule evaluation timeout。
- follow-up が再び同 violation を生むループ。

### 21.8 Security tests

- tool output 内の prompt injection が critic/template policy を迂回しない。
- YAML tag/anchor/alias、prototype pollution key を拒否する。
- command substitution、shell metacharacter を argv として誤実行しない。
- secret patterns と `.env` 内容が incident/reflection に残らない。
- project rule が global guard を弱めない。
- malicious repository が `.pi/learning/rules` を変更した場合の trust policy。

## 22. 観測性

最低限の metrics:

- incidents created / deduplicated / quarantined
- reflection success / invalid / timeout
- candidate count by type
- shadow matches / would-block / disputes / errors
- active passes / warns / blocks
- promotion / suspension / retirement
- hook latency p50/p95/p99
- ledger/storage errors
- follow-up loop prevention count

ログには session ID の hash と rule ID を含めるが、prompt や tool output 全文は含めない。`pi-learn doctor` は schema version、storage health、active snapshot、lock、Pi API compatibility を診断する。

## 23. 性能目標

- `tool_call` hook の verifier 評価 p95: 20 ms 以下（I/O を除く）。
- active snapshot load 後の rule 評価はメモリ内で行う。
- workspace reconciliation は `turn_end`/`agent_end` に限定し、event loop を長時間ブロックしない。
- 100 active + 500 shadow rules を上限の初期値とし、scope/phase/fact index で候補を絞る。
- observation/ledger は月次または size-based rotation を行う。
- retention default: ledger 30 日、observation 180 日、incident/transition は無期限。設定で変更可能。

## 24. 互換性と移行

- 永続形式はすべて `schema_version` を持つ。
- reader は現行と 1 世代前を読み、writer は現行だけを書く。
- migration は dry-run、backup、report を備える。
- evaluator version が decision semantics を変える場合、全 active rules を shadow replay し、差分承認まで旧 evaluator snapshot を使う。
- Pi API の version 差分は adapter と contract test で吸収する。

## 25. Codex 向け具体的タスク分解

以下の順序で実装する。各タスクは小さな PR/commit 単位にし、前段の acceptance criteria を満たしてから次へ進む。

### Task 1: Repository scaffold と契約

実装:

- TypeScript package、lint/test/build scripts。
- `extensions/learner/index.ts` と adapter interface。
- 4 Pi event の contract fixture を取得する spike。
- ADR: standard vs strict completion gate。

Acceptance criteria:

- extension を `pi -e` でロードできる。
- 4 event を受けて fixture と同じ canonical event を出力できる。
- Pi package version と型定義の hash を記録する。

### Task 2: Schemas と storage

実装:

- incident/reflection/rule/config/observation/transition schema。
- strict validator。
- atomic file、JSONL append、lock、crash recovery。
- canonical JSON と content hash。

Acceptance criteria:

- malformed/unknown fields を拒否する。
- incomplete JSONL tail から復旧できる。
- concurrent writer test が合格する。

### Task 3: Evidence ledger

実装:

- canonical tool call/result model。
- bash/powershell/read/edit/write 用 normalizer。
- workspace baseline と reconciliation。
- relevant change sequence と command success evidence。

Acceptance criteria:

- edit/write と bash 経由変更を同じ changed_files fact に統合できる。
- command evidence が後続変更で invalidate される。
- project-root 外 path を拒否する。

### Task 4: Verifier DSL/compiler/engine

実装:

- v1 fact/operator/requirement。
- YAML parser hardening。
- compile to immutable in-memory rules。
- phase/scope index と decision composition。
- explain/replay API。

Acceptance criteria:

- 同一 input の deterministic property test が合格。
- shadow rule が block を返さない。
- active evaluation_error の fail-closed behavior が reason code 付きで動く。

### Task 5: Rule state machine と CLI core

実装:

- candidate/shadow/active/rejected/suspended/retired。
- transition append log と revision/CAS。
- CLI `validate/list/show/explain/replay/promote/reject/suspend/resume/retire`。

Acceptance criteria:

- 禁止遷移をすべて拒否する。
- promotion readiness 未達では promote できない。
- active file の in-place edit を検知・拒否する。

### Task 6: Extension enforcement

実装:

- `before_agent_start` snapshot/context。
- `tool_call` active block と shadow observation。
- `turn_end` ledger update。
- `agent_end` reconciliation/completion check。
- standard follow-up recursion guard。
- strict `finish_task` tool。

Acceptance criteria:

- dirty tree の destructive command rule を hard block できる。
- typecheck completion rule の standard/strict E2E が通る。
- non-interactive mode で UI confirmation に依存しない。

### Task 7: Incident pipeline

実装:

- high/low precision detectors。
- redaction と dedupe。
- `/incident` command。
- incident list/show/relate CLI。

Acceptance criteria:

- tool failure、active block、manual correction から incident が作られる。
- secret fixture が保存データに出現しない。
- repeated incident が関連付けられ、消去されない。

### Task 8: Critic と artifact candidates

実装:

- queue/worker/critic adapter。
- versioned reflection prompt。
- strict JSON generation/validation/quarantine。
- artifact classifier と 3 種類の staging writer。

Acceptance criteria:

- critic unavailable/timeout で Pi の作業が止まらない。
- malicious output が arbitrary command/code を生成・実行できない。
- knowledge/skill は承認前に本番ファイルへ書かれない。

### Task 9: Shadow analytics と promotion UX

実装:

- observation aggregator と dispute。
- shadow report/readiness。
- slash commands `/rules`, `/rule`, `/promote-rule`, `/suspend-rule`。
- diff/evidence/impact preview。

Acceptance criteria:

- report の集計値を raw observations から再構築できる。
- dispute で active rule が設定通り suspend される。
- promotion transition に承認者、hash、統計 snapshot が残る。

### Task 10: Hardening と配布

実装:

- platform matrix、load/performance/fault/security tests。
- metrics、doctor、retention/rotation。
- Pi package manifest、install guide、troubleshooting、migration。
- threat model と運用 runbook。

Acceptance criteria:

- Phase 5 完了条件を満たす。
- clean environment で install → init → shadow → promote → suspend を再現できる。
- security review の high/critical issue が 0。

## 26. Definition of Done

MVP は次をすべて満たした時点で完了とする。

- 4 つの Pi Extension event を adapter 経由で利用している。
- incident が append-only で記録され、機密が redaction される。
- reflection と candidate が schema/policy validation される。
- knowledge/skill/verifier が別々に staging される。
- verifier が任意コードなしの DSL で表現される。
- shadow mode が作業を block せず観測を残す。
- promotion が state machine と監査ログを通る。
- active pre-tool verifier が決定論的に block する。
- standard/strict completion の保証差が文書・テストに反映される。
- suspend/rollback/kill switch が機能する。
- unit/integration/E2E/replay/security/fault tests が CI で合格する。
- Codex が README の手順だけでローカル導入とデモを再現できる。

## 27. 未決事項

実装前に決めるべき事項:

1. critic provider/model と、外部送信を許可する evidence 範囲。
2. standard mode をデフォルトにするか、strict finish をプロジェクトで必須化するか。
3. global learning を初期リリースに含めるか。
4. git 非依存 workspace snapshot の対象範囲と性能予算。
5. command normalizer が安全に扱える shell grammar の範囲。
6. knowledge の AGENTS.md 適用位置と merge policy。
7. learned Skill の project/global discovery path と命名規約。
8. shadow observation に対する confirmed violation の付与方法。

推奨初期値は、project scope のみ、manual promotion、standard completion + opt-in strict、外部 critic 無効、command 自動実行なしである。

## 28. 参考資料

- [Pi Extension API documentation](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)
- [Pi Extension type definitions](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/extensions/types.ts)
- [Pi SDK documentation](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md)
- [Pi Skills documentation](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md)
- [Pi Packages documentation](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/packages.md)

Pi は更新が速いため、上記リンクの `main` だけでなく、実装時に使用する installed package の型定義と version を contract test の基準にすること。
