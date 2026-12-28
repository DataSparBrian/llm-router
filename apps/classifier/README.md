# Classifier

Spin app (TypeScript) for the optional model check (ADRs 0021 and 0022). The routers of its region call it, after a sampled request's answer, with the request's scanned texts; it asks a self-hosted model server the yes/no questions in its config and returns the flags whose score reached their threshold. Its answer never changes routing: the router logs the flags for review. Its only outbound host is `model_origin`.

```mermaid
flowchart LR
  R[Router] -- "POST /v1/classify (signed, after the answer)" --> C[Classifier]
  C -- "decision request: state + yes/no questions" --> M[Model server, self-hosted]
```

## Routes

| Route | Audience | What it does |
|---|---|---|
| `POST /v1/classify` | `classifier` | Runs the configured checks on `texts` (joined by newlines). 200 with `complete: true` and the flags raised; 200 with `complete: false` and no flags when the text is over `model.max_text_bytes` (not sent); 503 `MODEL_UNAVAILABLE` with `Retry-After: 2` when the model server fails, is slower than `model.timeout_ms` or answers in the wrong shape |
| `GET /healthz` | none | The service runs (does not check the model server) |

The contract is `packages/contracts/openapi/classifier.yaml`. Every route but `/healthz` needs an ADR 0016 assertion for audience `classifier`, checked before the body is read. The reply is not signed; the router logs only flag names it has configured.

## Settings

| Spin variable | Default | Meaning |
|---|---|---|
| `model_origin` | required | `scheme://host:port` of the model server, no path |
| `model_path` | required | Path of its decision endpoint |
| `assertion_keys` | required, secret | Accepted keys (`kid:base64url,…`; two during a rotation) |
| `classifier_audience` | classifier | Audience signed into accepted assertions |
| `region` | required | Region signed into accepted assertions |

The `classifier` section of the config (`config/example.yaml`, written to `config/classifier.yaml` by `npm run gen:config` and embedded at build) sets `model.timeout_ms` (400), `model.max_text_bytes` (8,192) and the checks: each has a name, the class (`flags_class`) or safety category (`flags_category`) it raises, the question, and the threshold. Set thresholds from labelled data for the model you run: a model's score is not a calibrated probability, and the example's 0.5 is a placeholder. No model or vendor is named in code or config (plan D11); the models tested are in `docs/results/m5-spike.md`.

The model server receives request text. Run it on your own network, reachable only by the classifiers, with request logging off. The classifier logs no text: only the tenant, status, timings and the failure class.

## SLO

The classifier's own added time, excluding the model call, at most **15 ms at p95** at the rate the model server sustains. Measured: 4.70 ms at 20 checks a second, with the mock as the model server (`docs/results/m5-baseline.md`).
