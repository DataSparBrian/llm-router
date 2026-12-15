# llm-router

An enterprise LLM routing platform: one endpoint, compatible with a documented subset of the OpenAI chat-completions API, in front of many models, with residency, data-class rules, quotas, budgets and safety enforced in one place, and every routing decision explained.

Status: design complete, implementation starting. See [the roadmap](docs/roadmap.md).

## What it does

Every request passes five phases, and only one of them decides:

```mermaid
flowchart LR
  G[Gate<br/>location, auth, quotas] --> L[Lookups<br/>lane, budget, session]
  L --> J[Judge<br/>data class, safety, complexity]
  J --> D[Decide<br/>health, admission, tier policy]
  D --> S[Serve<br/>adapter, model call, output DLP, settle]
```

Phases before Decide only remove options. Decide ranks what is left and picks one tier.

## Design principles

- Residency is a physical fact: traffic is decrypted only in the tenant's authorized region.
- Tokens are issued centrally and verified locally; signed, short-lived, minimal claims.
- Restricted data fails closed.
- Budgets reserve the worst case before a call and settle the actual cost after.
- Retries happen only before the first token reaches the client.
- Logs never carry prompt or response text.

Decisions and their reasons are recorded in [docs/adr](docs/adr/).

## Repository layout

| Path | Contents |
|---|---|
| `docs/roadmap.md` | Milestones, build order, definition of done |
| `docs/adr/` | Architecture decision records |
| `docs/plans/` | Per-milestone implementation plans |
| `config/example.yaml` | Shape of tenant and tier configuration (no real endpoints) |

## License

Apache License 2.0. See [LICENSE](LICENSE).
