# CLAUDE.md

Working conventions for AI coding agents in this repository.

## Roles

- The repository owner is the architect and reviewer. Agents write the code; the owner reviews every line.
- Code must be readable by a reviewer who reads TypeScript fluently but does not write it daily: plain names, small functions, no clever one-liners.

## Sources of truth

- Design intent: the decision records in `docs/adr/`. When a decision changes, write a new ADR that supersedes the old one; never edit an accepted ADR's decision.
- Order of work: `docs/roadmap.md`. Each milestone gets a plan in `docs/plans/` before code.
- An open design decision is settled in an ADR before any code depends on it.

## Definition of done

A milestone is done only when it passes all seven gates in `docs/roadmap.md`: contract, SLO measured under load, failure mode proven, observability, tests in CI, least privilege with no secrets, versioned deploys with a runbook.

## Engineering rules

- Language: TypeScript for the edge router and services. Validate every input at the boundary.
- Test first: write the failing test, make it pass, commit.
- Small pull requests, one task each. `main` is protected; CI must be green.
- Pin third-party actions and dependencies to exact versions; GitHub Actions by commit SHA.
- No new third-party dependency without a one-line justification in the pull request.

## Public-repository hygiene

- Never commit secrets, hostnames, IP addresses, internal network names, or account identifiers. Real endpoints live only in untracked `config/local*.yaml` or the runtime's secret store.
- Examples use `example.com` and placeholder values.
- Logs, tests and fixtures never contain real prompts or personal data.

## Docs and diagrams

- Diagrams in Markdown use Mermaid. No ASCII art.
- Keep docs short; link to the ADR instead of restating a decision.
