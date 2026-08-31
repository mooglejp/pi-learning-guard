# Data migration policy

Persistent documents carry `schema_version`. Writers emit version 1. Readers
currently accept version 1; a future version must add a dry-run migration that:

1. validates the source and reports every planned change;
2. writes a backup beside the learning root;
3. migrates into a temporary directory;
4. fsyncs and atomically swaps only after complete validation; and
5. preserves append-only source logs for audit.

Evaluator changes that alter decisions are not storage-only migrations. Replay all
active rules under both evaluator versions and retain the prior active snapshot
until the decision diff is explicitly approved.
