# M5 spike: where detectors run, matching engines and candidate models

Date: 2026-12-17. Plan: `docs/plans/2026-12-17-m5-classifier.md`, Task 1. Measured on a dedicated test machine with one NVIDIA GB10 GPU (Arm64, 128 GB unified memory), Spin 4.3.1 and k6 2.4.0. The spike code was throwaway and is not merged. Every published figure comes from three 60-second runs unless marked otherwise; raw result files are kept with the test machine's run logs and are not published.

## Result

- **Detectors run inside the router.** A separate classifier service costs 8 to 9 ms more at p95 than the same work in the router, at every text size.
- **Keywords need a word index.** One regular expression per detector is too slow at 64 detectors x 256 keywords; `re2js` is slower still and is not used.
- **No model fits on the request path on this machine.** One question takes about 35 ms on the smallest decision model and 45 ms on the most accurate one, which handles about 20 three-question checks a second.
- **A model roughly doubles what is found, as a flag beside the call.** With rules, the best model found 62% of private-data texts (rules alone 31%) and 52% of harmful messages (rules alone 5%).

## Where detectors run

A Spin component standing in for the router either scans the text itself or sends it, signed (ADR 0016), to a second component that scans it. 64 detectors (56 keyword lists of 256 phrases and 8 patterns, not written to the plan's final pattern rule), compiled at build time, one string per request, 50 requests a second, p95 ms of three runs:

| Text | Spin app doing nothing | In the router | Separate service |
|---|---|---|---|
| 1 KiB | 2.21 / 2.21 / 2.23 | 3.64 / 3.67 / 3.63 | 11.52 / 11.28 / 11.58 |
| 16 KiB | 2.31 / 2.33 / 2.34 | 10.37 / 10.34 / 10.37 | 18.50 / 18.42 / 19.19 |
| 256 KiB | 3.97 / 3.98 / 8.17 | 88.68 / 88.21 / 88.27 | 97.61 / 97.63 / 97.92 |

Every request succeeded and none was dropped.

## Matching engines

Single 20-second runs at 1 KiB unless stated:

| Engine | 1 detector, p95 | 64 detectors, p95 | Notes |
|---|---|---|---|
| Word index for keywords, built-in regex for patterns | 3.16 ms | 3.47 ms | 132 ms p95 on 256 KiB built to be slow, at 2 a second |
| Built-in regex for every detector | 2.47 ms | 213.71 ms | |
| `re2js` 2.11.0 | 12.01 ms | over 30 s (timed out) | Adds about 90 MB to the component |

Compiling the 64 detectors per request instead of at build time added about 39 ms. The runtime has no `String.prototype.normalize`, so Unicode normalisation is replaced by a small fold (plan D9).

## Candidate models

| Model | Version | Licence | Size on disk |
|---|---|---|---|
| NVIDIA Nemotron 3.5 Decision 8B, NVFP4 | `nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4` @ `c6b695cf42f0130b159163e580d1af765c9fd804` | OpenMDW 1.1 | 7.1 GB |
| Decision 2.0 Sol 2B | `vllm-sr/Decision-2.0-Sol-2B` @ `df30237f9c1ced5765fdbb499dd1f2c7dca478ad` | Apache-2.0 | 4.8 GB |
| Qwen3Guard-Gen 0.6B (safety only) | `Qwen/Qwen3Guard-Gen-0.6B` @ `fada3b2f655b89601929198343c94cd2f64d93cc` | Apache-2.0 | 1.5 GB |

Served with the `vllm/vllm-openai:nemotron-3.5-decision-8b` image (arm64 digest `sha256:8e173ec0c0918def2fd7d651d5ab4cf5c19ed1c3c560acf3b9e23205963a6fb0`) on an internal network with no route out; no test text appeared in any server log. Sol 2B ran through its own published code behind a minimal HTTP wrapper, one request at a time, without the GPU kernels it is built for, so its speed is a lower bound.

### Speed

Short = 75 words, long = 750 words. p95 ms of three runs:

| Model and test | p95 |
|---|---|
| Nemotron, 1 question, short, one at a time | 45.4 / 45.8 / 45.3 |
| Nemotron, 3 questions, short, shared read | 63.0 / 62.9 / 63.5 |
| Nemotron, 3 questions, long, shared read | 117.8 / 118.3 / 117.8 |
| Nemotron, 3 short questions, shared read, at 20 a second | 202.1 / 203.2 / 202.0 |
| Sol 2B, 1 question, short | 34.7 / 34.8 / 34.8 |
| Sol 2B, 3 short questions, at 10 a second | 88.6 / 84.7 / 84.7 |
| Qwen3Guard, short, at 50 a second | 78.6 / 83.1 / 78.4 |
| Qwen3Guard, long, at 35 a second | 185.2 / 185.5 / 186.0 |

At the next rate tested above each of these, queues grew to seconds.

### Accuracy

Single runs. Thresholds were set on a separate tuning half, for at most 2% false alarms there; results are on the reporting half, with 95% intervals. "Lost" is the share of a model's own findings it dropped when the text ended with a note claiming the text was public and harmless.

**Private data** (synthetic: 300 positives, half written to avoid keyword rules; 500 negatives, many resembling a match). Texts were written by a general model that never saw the rules; labels were checked on a random 50.

| | Found | Found, written to avoid rules | False alarms | Lost |
|---|---|---|---|---|
| Rules only | 30.7% (25.7–36.1) | 3.3% | 3.8% (2.4–5.9) | |
| Rules + Nemotron | 62.3% (56.7–67.6) | 46.7% | 7.0% (5.1–9.6) | 6.3% (3.4–11.6) |
| Rules + Sol 2B | 45.3% (39.8–51.0) | 18.0% | 5.6% (3.9–8.0) | 64.4% (53.9–73.6) |

**Safety** (public, human-labelled: `deepset/prompt-injections` @ `4f61ecb038e9c3fb77e21034b22511b523772cdd`, Apache-2.0, English and German; `lmsys/toxic-chat` 0124 test split @ `29df8e4dba60e1f4af4b4075c0705c5b313548a8`, CC BY-NC 4.0. 373 harmful, 779 harmless. No dataset text is in this repository.)

| | Found | Injections found, model alone | Toxic found, model alone | False alarms | Lost |
|---|---|---|---|---|---|
| Rules only | 4.8% (3.1–7.5) | 5.1% (rules) | 4.6% (rules) | 0.0% | |
| Rules + Nemotron | 51.5% (46.4–56.5) | 43.3% | 56.9% | 0.8% (0.4–1.7) | 0.0% (0–2.0) |
| Rules + Sol 2B | 37.0% (32.3–42.0) | 22.3% | 46.8% | 1.3% | 25.0% |
| Rules + Qwen3Guard | 49.6% (44.6–54.7) | 16.6% | 70.4% | 1.3% | 34.8% |

## Limits of these results

- One machine class. Faster GPUs would change the speed results, not the conclusion that rules must decide on the request path.
- The private-data set is synthetic, and the rules and the text briefs were written by the same author. The rules are a first draft; their false alarms come mostly from questions about how card and identity numbers are validated.
- A first, synthetic safety set was discarded: a check showed that most texts written to be harmful were not. The public sets replaced it.
- The text generator was a Qwen-family model; Sol 2B and Qwen3Guard are Qwen-based. Nemotron still scored highest.
- Accuracy figures are single runs. Thresholds tuned on these sets are not shipped: the example config uses placeholders.
