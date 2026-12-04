# Starter prompts

This release includes four original, general-purpose examples written for CanvasWeave. The current user decides the subject, count, aspect ratio, and style. Discover names, categories, and tags first, then read the selected body as needed. Reading an example does not call a model. User-maintained resource content is stored locally and does not rewrite these bundled defaults.

`starter-prompts.json` contains the original name/body mapping. `catalog.json` preserves stable keys, source metadata, ordering, and SHA-256 hashes. Keep the source file UTF-8 without a BOM, with LF line endings. After changing a source body or name, update the corresponding catalogue text, recalculate `source.sha256` and each item's `sourceHash` from the exact source-file bytes, and recalculate `contentHash` from the decoded body's UTF-8 bytes. Retain the original schema and stable keys. This makes hashes unchanged by Git's LF normalization.

The general import utility in `api/scripts/import-prompts.mjs` has its own fixed classifications and is not a reimport command for these starter entries. Do not run it against this file as a shortcut to maintaining this catalogue.

Public defaults use English. The interface language switch does not rewrite editable prompt bodies or existing user data. The release excludes private business prompts, personal import collections, and customer cases. See the [Agent guide](../../../docs/agent-guide.en.md) for selecting and adapting a task copy.
