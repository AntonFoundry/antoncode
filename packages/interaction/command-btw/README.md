---
description: "Ask a side question in a separate subagent conversation."
kind: "package-reference"
---

# @deepseek-ai/dsh-command-btw

## Summary

Use `/btw <question>` to open a side conversation in the Web client's right sidebar. A related question can reuse completed work from the current Session. The child runs in its own Session and settles outside the main conversation.

## Table of Contents

- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Configuration

The optional `contextRelation` service classifies the question. Related questions use the configured fork provider, and unrelated questions use the configured spawn provider. Without a classifier, the command checks recent user messages for shared subject terms.

The base composition tries `vazhi/auto` first. Administrators can replace `routes` with an ordered list of provider and model candidates. Unavailable candidates are skipped before child creation. Set `fallback: inherit-parent` to use the parent route when no candidate is available, or `fallback: error` to report the failure. The default depth limit permits one layer of side conversations.

## Model Experience

### Side question

#### What the model sees

The child receives the question from `/btw` as a prompt in its own Session. A related child inherits the parent's completed turns. A fresh child starts with its own composition and permissions.

#### Token effect

A related child carries the inherited turns in its input. A fresh child uses its own history. The parent does not make another model request for the side question.

#### KV Cache effect

Reuse depends on whether the chosen route serves the same completed-turn prefix with the same model.

## Known Limitations and Deferred Work

- Without a classifier, related questions whose wording shares no subject terms with recent user messages open a fresh child.
- Route ordering is administrator-defined. The LLM catalog does not supply prices for cost-based sorting.

### Dev Note

The Web dispatcher opens the child from local command-result metadata. That routing data stays outside the Session log.
