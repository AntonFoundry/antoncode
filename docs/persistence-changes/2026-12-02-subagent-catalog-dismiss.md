---
description: Records a persistence type transition and its compatibility acknowledgement.
kind: persistence-change
---

# 2026-12-02-subagent-catalog-dismiss

## Summary

Adds the released subagent/catalog/dismiss event for parent-owned catalog curation.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-subagent-catalog-dismiss
baseline: false
changes:
  - root: "event:subagent/catalog/dismiss"
    previous: null
    after: "519ec221efb16f162e65ff57bb09bdc9d50406e4a46e4291ecee8cb31e9a1d63"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

New event type, so no existing log contains it and no existing record changes. The event is appended only by the SubagentRuntime dismissal remote; the subagentCatalog projection folds it into a dismissed id set and marks matching view rows, while every other reader ignores the type. Older checkouts refuse a log containing the unknown non-ignorable type before execution, the safe fail-closed behavior the compatibility rules accept for unsupported required data; logs stay readable in every checkout that declares the type. Dismissal never rewrites or removes events, and the child Session is untouched.

<a id="verification"></a>
## Verification

pnpm run gen-persistence-catalog regenerated the vocabulary; npx vitest run packages/subagent/subagent/tests/catalog.spec.ts packages/subagent/subagent/tests/dismiss-child.spec.ts: 37 tests passed, covering the fold, the live and cold dismissal paths, and idempotent re-dismissal.

<a id="dev-note"></a>
## Dev Note

None.
