# `@deepseek-ai/dsh-command-btw`

Registers the human-facing `/btw <question>` command. The command launches a managed, caller-delivered subagent so the primary conversation does not receive a settlement notice or a second model turn. The Web client opens the returned child in the existing right Sidebar subagent chat resource.

The optional `contextRelation` service decides whether the question is related to the current work. Related questions use the configured fork provider; unrelated questions use the configured spawn provider. When that service is absent, the command applies a conservative recent-user-message subject-term heuristic and defaults to a fresh child when no overlap is found.

The base composition selects the free `vazhi/auto` route first; deployments may replace this list with another free route or a local model. `routes` is an administrator-ordered list of provider/model candidates. The order is the cost policy; the generic LLM catalog does not publish monetary prices. Unavailable candidates are skipped before child creation. `fallback: inherit-parent` uses the parent route when no candidate is available; `fallback: error` reports an actionable failure instead. The default depth cap permits one sidecar level and prevents recursive sidecars.

## Model experience

The child receives one side-question prompt and runs with its own Session, model request history, and lifecycle. Related forks inherit only the parent's completed-turn prefix. Unrelated spawned children start without the primary transcript. The sidecar does not add tools or write operations beyond the selected child composition; deployment policy controls its permissions. The selected route may reduce token cost and cache reuse compared with the parent route.
