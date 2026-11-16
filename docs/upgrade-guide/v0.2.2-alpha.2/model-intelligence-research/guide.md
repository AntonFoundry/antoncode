---
kind: upgrade-guide
description: "Model intelligence no longer runs unattended research or exposes the researchNow method."
---

# Maintain the model-intelligence datasheet manually

## Change

The model-intelligence service no longer schedules research or exposes `researchNow`. Its previous research path sent an unlogged model request. The existing `researchIntervalHours`, `checkIntervalMinutes`, and `researchRoute` configuration fields remain accepted but have no effect. Existing datasheets are preserved and loaded when the service starts.

## Migration

1. Review and maintain `$DSH_HOME/model-intel.json` using the format in the [model-intel package reference](../../../../packages/subagent/model-intel/README.md). Do not place credentials in it.
2. Restart the service to load the reviewed file, then query an approved model through `list_subagent_models` and check the reported research date. Research scores are unverified advice; missing or stale data must not be treated as a capability ranking.
