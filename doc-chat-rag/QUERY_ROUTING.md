# Query-based model routing

Chanakya AI scores every chat request and runs only the models that request needs. A greeting uses one model;
an architecture review may use three. The router sits inside the existing chat path (`POST /api/chat`): it
decides, and the existing adaptive orchestrator (`backend/src/orchestration/`) executes. There is no second chat
pipeline. The same code runs in this app (`backend/`) and in the desktop app.

## Architecture

```text
POST /api/chat  (routes/chat.js — unchanged entry point, unchanged streaming protocol)
  │
  ├─ queryAnalyzer.analyzeQueryDeterministic ── signals (coding, maths, documents, freshness, tools …)
  │     └─ routingPolicy.decideRouting ──────── 8 weighted features → score 0-100 → task policy → mode
  │           validateRoutingDecision (strict JSON schema; malformed → fallbackRoutingDecision = FAST/primary)
  │
  ├─ resolveRoutingDecision(decision, capability registry)
  │     roles → installed Ollama tags (exact names from /api/tags), never an embedding model, never "all models"
  │
  ├─ FAST / SMART without a check ─► ONE model streams directly (the existing single-model path)
  │
  └─ SMART + check / MULTI / EXPERT ─► AdaptiveOrchestrator.run (same orchestrator as before)
        modelRouter.routeFromDecision   allowedModels = the selected models only
        applyModeLimits                 call budget per mode (SMART ≤ 4, MULTI = n+1, EXPERT = n+verify+1)
        executor + ResourceScheduler    ≤ 1 large (14B) model at a time on a 6 GB GPU, no cross-fallback in panels
        verifier (SMART, EXPERT)        an independent model checks; failures → "incomplete", never an empty answer
        synthesizer (Qwen3.5 9B)        one final answer streams; specialist-direct when no synthesis is needed
        unload specialists              keep_alive 0 for specialists loaded only for this answer (GPU < 8 GB)
  │
  └─ provenance.execution (mode, models, count, verification, time) → UI chip;  telemetry.recordDecision → logs
```

## Model mapping

| Role              | Ollama tag (first installed wins)                          | Used for                                               |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| `primary_model`   | `hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M`              | conversation, explanations, general coding, synthesis  |
| `technical_model` | `hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M`                         | technical analysis, architecture, system design review |
| `reasoning_model` | `hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M` | maths, logic, multi-step reasoning, verification       |
| `light_model`     | `hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M` | extraction, short summaries, classification            |
| embedding primary | `embeddinggemma:latest`                                    | document embeddings, RAG, semantic memory              |
| embedding alt.    | `nomic-embed-text:latest`                                  | alternative index, benchmarking                        |

Override a role with `ROUTER_PRIMARY_MODEL`, `ROUTER_TECHNICAL_MODEL`, `ROUTER_REASONING_MODEL`, `ROUTER_LIGHT_MODEL`.
`GET /api/orchestration/models` shows the resolved registry (availability, loaded status, VRAM, validation).
A model the person picks in Settings still wins over the router.

## Scoring

| Feature                 | Weight | Feature            | Weight |
| ----------------------- | -----: | ------------------ | -----: |
| reasoning depth         |     20 | comparison         |     10 |
| number of subtasks      |     15 | context dependency |     10 |
| technical complexity    |     15 | architecture       |     10 |
| multiple domains        |     10 | verification need  |     10 |

The score is rule-based (`classifier: rule-based`); a trained classifier can be plugged in through the classifier
interface in `routingPolicy.js` and falls back to the rules if it fails. Length alone never raises the score.
The task policy then bounds the mode (for example, conversation is always FAST, enterprise architecture always
EXPERT):

| Score  | Mode   | Models                                         | Judge / verification               |
| ------ | ------ | ---------------------------------------------- | ---------------------------------- |
| 0-30   | FAST   | 1                                              | none                               |
| 31-60  | SMART  | 1 specialist (+1 verifier when the task needs it) | independent check, optional     |
| 61-80  | MULTI  | 2, independently                               | none; Qwen3.5 synthesises          |
| 81-100 | EXPERT | ≤ 3                                            | one cross-verification + synthesis |

## Routing examples (from the 60-query test set)

| Query (shortened)                                             | Score | Mode   | Task                    | Models run                      | Calls |
| ------------------------------------------------------------- | ----: | ------ | ----------------------- | ------------------------------- | ----: |
| "hi"                                                          |     0 | FAST   | conversation            | Qwen3.5 9B                      |     1 |
| "Summarize in two sentences: The committee met …"             |    22 | FAST   | short_summary           | Phi-4 mini                      |     1 |
| "Which is faster, Python or C, and why?"                      |     2 | FAST   | general_knowledge       | Qwen3.5 9B                      |     1 |
| "Find the derivative of x^3 * sin(x)."                        |    31 | SMART  | advanced_math           | DeepSeek R1 → Qwen3.5 checks    |     3 |
| "Find and fix this backend bug: `add` returns a - b"          |    40 | SMART  | debugging               | Qwen3.5 → DeepSeek R1 checks    |     2 |
| "Fix the memory leak in this React component …"               |    31 | SMART  | debugging               | Qwen3.5 9B                      |     1 |
| "Plan a 3-step rollout for migrating authentication to JWT …" |    61 | MULTI  | technical_architecture  | Qwen3.5 9B + Qwen3 14B          |     3 |
| "Analyse the cash-flow section of the uploaded statement …"   |    61 | MULTI  | document_analysis       | Qwen3.5 9B + Qwen3 14B          |     3 |
| "Microservices vs modular monolith for a 40-developer fintech …" | 81 | EXPERT | enterprise_architecture | Qwen3.5 + Qwen3 14B + DeepSeek R1 |   5 |

Run the whole set: `node scripts/routing-eval.mjs` (add `--baseline` to see the previous engine's plan).
Result: 56/60 modes exactly as expected, 60/60 within each query's accepted modes; 29 FAST, 19 SMART, 8 MULTI,
4 EXPERT; at most 3 models ever, never an embedding model.

## Embeddings and RAG

Each embedding model has its own LanceDB table, recorded in a per-user manifest
(`users/<id>/lancedb/embedding-manifest.json`) with its model, prefixes and dimensions
(`backend/src/services/embeddingSpace.js`, `vectorService.js`):

- The existing `document_chunks` table is recorded as the `LEGACY_EMBEDDING_MODEL` (nomic-embed-text) index and is
  never modified.
- With `EMBEDDING_MODEL=embeddinggemma:latest`, existing chunks are re-embedded from their stored text into a new
  table in the background. Search keeps using the complete nomic table, with nomic query vectors, until the new
  table holds every document. New uploads during that time are written to both.
- Queries are always embedded with the searched table's model and prefixes. EmbeddingGemma uses its retrieval
  prefixes (`task: search result | query:` / `title: none | text:`).
- A vector of another dimension is refused. Deletes remove the document from every table. The embedding cache is
  keyed by model.
- To go back: `EMBEDDING_MODEL=nomic-embed-text:latest`. The old table is still there, so nothing is re-indexed.
- `GET /api/orchestration/models` → `embeddingIndex` shows the active model, the searched table and migration state.

## Streaming

FAST and SMART-without-check answers stream token by token from the one model, exactly as before. Multi-model
answers stream the synthesis; intermediate model outputs and reasoning are never sent to the client. When one model
is enough after a check (SMART, verification passed, the author is the synthesiser), its answer is delivered
directly without a second generation.

## Fallbacks

| Failure                            | Behaviour                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------- |
| analysis or router fails / bad JSON | `fallbackRoutingDecision`: FAST with Qwen3.5 9B                          |
| a role's model is not installed     | next installed model for that role; reason recorded in `fallback`        |
| a panel specialist fails            | the panel continues with the others (no cross-fallback, no extra calls)  |
| the multi-model run fails           | the existing single-model path answers with the routed model             |
| verification fails                  | verification status `incomplete`; the answer is still delivered          |

## API changes

- `GET /api/orchestration/models` (new): model registry: roles → Ollama names, availability, loaded and VRAM,
  validation warnings, and the user's `embeddingIndex` status.
- `GET /api/orchestration/config`: new `routing` block (thresholds, weights, classifier, roles, embeddings, task
  policies, keep-alive and unload settings).
- `GET /api/orchestration/telemetry`: records now carry `mode`, `score`, `taskType`, `intent`, `selectedModels`,
  `executedModels`, timings, tokens, load time, `vram` and `fallbackReasons`; `summary.byMode`. No prompt text.
- Chat stream and saved messages: `provenance.execution = { mode, score, task, models, modelsExecuted, calls,
  verification, verificationKind, durationMs, fallback? }`. Older clients ignore it.
- Log lines: `[router] <id> mode=FAST score=0 task=conversation selected=… executed=… calls=1 … ok` and
  `[orchestrator] <id> mode=EXPERT …` (turn off with `ORCHESTRATOR_LOG=off`).

## UI

The answer header shows one chip, for example `Fast · Qwen3.5 9B · 1 model · 2.3s`. Click it to see the
complexity score, task, models, call count, verification and any fallback. To hide it, run
`localStorage.setItem('chanakya-show-routing', 'false')` in the app's developer console.

## Configuration

See the "Query-based model routing" and "Embeddings" blocks in `backend/.env.example`. `QUERY_ROUTING_ENABLED=false`
restores the previous orchestration behaviour.

## Tests

```powershell
cd backend
node --test tests/queryRoutingModes.test.mjs tests/queryRoutingModes.e2e.test.mjs src/services/embeddingSpaces.test.js
```

- `queryRoutingModes.test.mjs` (21 tests): the 60-query set, per-mode limits, schema validation and malformed
  JSON, fallbacks, configurable thresholds and weights, the classifier interface, the registry, and the scheduler's
  large-model limit.
- `queryRoutingModes.e2e.test.mjs` (11 tests): `POST /api/chat` against a fake Ollama with the installed models:
  each mode, specialist and whole-run failure, the person's own model choice, telemetry and the diagnostics
  endpoints.
- `embeddingSpaces.test.js` (3 tests): nomic → EmbeddingGemma migration, dual writes, deletes, and cache isolation.

## Measurements

Measured on this machine (16 CPU threads, 23.6 GiB RAM, RTX 3050 6 GB) with `scripts/routing-benchmark.mjs`
(one fixed 256-token prompt per model; results in the desktop app's `backend/scripts/bench-results/`).

| Model           | Resident size | In VRAM          | Cold call (load) | Warm call | Speed      |
| --------------- | ------------: | ---------------: | ---------------: | --------: | ---------: |
| Qwen3.5 9B      |      6.9 GiB  | 3.2 GiB (46 %)   | 61.8 s (23.8 s)  |    39.3 s |  6.6 tok/s |
| Qwen3 14B       |     13.5 GiB  | 4.0 GiB (29 %)   | 104.7 s (19.8 s) |    75.7 s |  3.4 tok/s |
| DeepSeek R1 14B |     10.4 GiB  | 4.0 GiB (38 %)   | 83.7 s (17.9 s)  |    64.3 s |  4.0 tok/s |
| Phi-4 mini      |      3.0 GiB  | 3.0 GiB (100 %)  | 9.9 s (6.8 s)    |     4.0 s | 50.1 tok/s |
| EmbeddingGemma  |      0.6 GiB  |                  | 16 chunks 6.6 s  |  0.26 s   | 768 dims   |
| Nomic Embed     |      0.3 GiB  |                  | 16 chunks 1.2 s  |  0.29 s   | 768 dims   |

Idle: 0.7 of 6 GiB VRAM in use, 10.7 GiB RAM free. With Qwen3 14B resident, free RAM falls to 1.4 GiB: two 14B
models cannot be resident together, which is why `ROUTER_MAX_LARGE_CONCURRENT=1` runs them one after another and
specialists are unloaded after a multi-model answer.

**Latency, routing on vs the previous engine** (60-query plan × the measured warm call times above;
`node scripts/routing-eval.mjs --calls=<bench.json>` and `--baseline`):

| Group                                                    | Queries | Model calls (on / before) | Est. time per query (on / before) |
| -------------------------------------------------------- | ------: | ------------------------: | --------------------------------: |
| Simple: one model in both                                |      36 |                   36 / 36 |                       36 s / 18 s |
| Complex: multi-model in both                             |      17 |                   49 / 70 |                     153 s / 301 s |
| Architecture / RBAC / logic now SMART-EXPERT (was 1 model) |     7 |                   27 / 7  |                      224 s / 45 s |
| All 60                                                   |      60 |                 112 / 113 |       total 5,481 s / 6,072 s (−10 %) |

The simple-query difference is the model choice, not extra calls. The router answers conversation with Qwen3.5 9B,
as specified, and uses Phi-4 mini only for extraction and short summaries. The previous engine's plan, in the test
configuration, used Phi-4 mini for most simple turns. To trade quality for speed, use `ROUTER_POLICY_OVERRIDES`, for
example `{"conversation":{"models":["light_model","primary_model"]}}`.

**Retrieval** (three documents, three questions, live Ollama): EmbeddingGemma and nomic both rank the right
document first 3/3. EmbeddingGemma separates it more clearly: a similarity gap to the next document of 0.45–0.50,
against 0.22–0.28 for nomic.

## Limitations

- Scoring is rule-based (English plus common Tamil cues). Unusual phrasing can land one mode off; the task policy
  bounds the damage, and the classifier interface allows a trained model later.
- Latency estimates for the 60-query set multiply planned calls by measured per-call times. They are not a full
  live run of every query.
- On a 6 GB GPU the 14B models are mostly in system RAM, so MULTI and EXPERT answers take minutes, not seconds.
- Re-indexing to EmbeddingGemma runs per user on first search or upload after the switch. Until it completes,
  search uses the nomic index.
- The routing chip's hide setting is a localStorage flag, with no switch in Settings yet.
