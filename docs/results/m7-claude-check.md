# M7: the Claude adapter against the real API

Date: 2026-12-29. Code: `0a7508b`, then `9e70b4e` for the two extra long-thinking requests. Script: `scripts/claude-check.ts`, run by hand on a laptop under Node.js, not Spin. Model: `claude-haiku-5-5`, API version `2026-10-21`. 20 requests, 494 prompt and 32,994 output tokens reported, about 0.017 USD at list price. Text, ids and account details were not recorded.

## Result

**The adapter handled every case correctly, and the run found one wrong default.** While a model thinks, the provider sends nothing but a ping every 30 s. The longest gaps were 29,995 and 29,997 ms, against the gateway's limit of 30,000 ms without data: a delay of a few milliseconds would have ended a healthy answer. `upstream_idle_timeout_ms` is now 45 s (was 30 s) and the router's `gateway_idle_timeout_ms` 50 s (was 35 s). The cost: a stream that really hangs is noticed 15 s later.

| Case | Complete | Streamed |
|---|---|---|
| Ordinary answer | `stop` | `stop` |
| System message | `stop` | `stop` |
| Stop sequence | `stop` | `stop` |
| Output limit of 12 tokens | `length`, 12 tokens | `length`, 12 tokens |
| `temperature`, `top_p`, `user` sent | answered, all three named as dropped | same |
| Wrong key (provider 401) | 502, class `account` | same |
| Unknown model (provider 404) | 502, class `account` | same |

## What was confirmed

- **Prompt count:** the usage we report (18 tokens) equals the provider's own token count for the same request.
- **Dropping is needed:** the API answers 400 when `temperature` is sent.
- **Thinking uses up `max_tokens`:** with a limit of 200, all 200 tokens were thinking and the answer was empty, with `finish_reason: length`. The README warns about this.

## Long thinking, streamed

| Effort, limit | First block | Longest silence | Provider pings | First text | End |
|---|---|---|---|---|---|
| `max`, 8,000 | 0.6 s | 30.0 s | 2 | none: the limit went to thinking | 30.9 s |
| `high`, 24,000 | 0.6 s | 2.4 s | 1 | 3.0 s | 3.0 s |
| `max`, 24,000 | 0.6 s | 30.0 s | 3 | none: the limit went to thinking | 80.7 s |

The first block comes at once, so `: started` tells the router early that the provider is at work (ADR 0026).

## Not tested

- A refusal (not provoked on purpose) and `model_context_window_exceeded` (too costly to cause). Their mapping is covered by unit tests only.
- Text after more than 30 s of thinking: both such answers reached the limit first.
- Prompt caching: the cache counts were 0 in every answer.
- The call to the real API from the app under Spin. The Spin tests use the mock provider.
