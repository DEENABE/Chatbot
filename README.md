# Chanakya Enterprise AI Assistant

A private, desktop-style knowledge assistant built around Ollama and a local LanceDB vector store. Documents, embeddings, chat history, speech recognition, and generation remain on the machine.

## Architecture

```text
PDF / DOCX / XLSX / CSV / TXT
            │
            ▼
   local text extraction
            │
            ▼
  overlapping text chunks ──► Ollama embeddings
                                  │
                                  ▼
                            local LanceDB
                                  │
User question ──► similarity search ──► cited context ──► Ollama generate ──► streamed answer
```

## Stack

- UI: React 19, Vite, Tailwind CSS, Framer Motion, Axios
- API: Node.js 20+, Express, Multer
- parsing: `pdf-parse`, `mammoth`, `read-excel-file`
- RAG: Ollama embeddings + LanceDB persisted under `backend/storage/lancedb`
- voice: browser microphone capture + Windows on-device speech recognition; browser speech synthesis for read-aloud

## Prerequisites

1. Install [Node.js 20 or newer](https://nodejs.org/).
2. Install [Ollama](https://ollama.com/) and start it:

   ```powershell
   ollama serve
   ```

3. Pull an embedding model and at least one chat model:

   ```powershell
   ollama pull embeddinggemma
   ollama pull llama3
   ```

   Models are discovered from the local Ollama installation. Choose General and Windows Agent models in Settings → Models; computer actions require a model that declares tool support.

## Install and run

```powershell
Copy-Item .env.example .env
npm install
npm run dev
```

Open `http://localhost:5173`. The local API listens only on `127.0.0.1:3001` and Vite proxies `/api` during development.

## Localhost with desktop tools

`npm run dev` now also starts a loopback tool host (`npm run dev:plain` is the old UI + API only mode), so the Windows Agent, app control and PowerShell/file/registry tools work from `http://localhost:5173`. Windows Repair execution, protected installs and Electron window features still need the installed app. See `docs/LOCALHOST_TOOL_MODE.md`.

## Coding workspace

Open **Code** in the sidebar or use the **Chat / Code** switch in the header. Connect an existing project folder, choose an installed model with tool support, and authorize workspace changes. Describe a task in the conversation; follow-up messages retain the previous task context. The adjacent panel provides a file explorer, source code, recorded diffs, action results, validation results and checkpoints. Narrow windows switch between the conversation and code using the **Chat / Code** tabs.

Failed tasks display the error and a **Retry task** action. Configuration changes and checkpoint restores retain their separate approvals. Open **Run & packages** to enable project commands and optional package downloads for the selected workspace. Each run/install asks for one-use approval, shows actual output and exit status, and offers Stop and localhost preview controls. Python setup uses WinGet; npm ships with the EXE. Python packages install into the project. These commands run with your Windows account access, without an OS sandbox. A completed file edit does not claim that a build or test passed. See [coding runtime details](docs/CODING_RUNTIME_UPGRADE.md).

## Adaptive multi-model orchestration

Every chat message is analysed before it is answered (`backend/src/orchestration/`, also in `doc-chat-rag/`).

- **Simple questions** stay fast: one model streams the answer, exactly as before.
- **Complex questions** run a short workflow, then one final model writes a single answer:
  1. Plan the work and split it into subtasks.
  2. Give each subtask to a specialist model.
  3. Have a _different_ model check the result.

```text
message ─► analyse (0-10 complexity, coding / maths / documents / current-info / tools)
        ─► choose workflow ─► pick models by capability ─► plan ─► run subtasks ─► verify ─► one answer
```

| Complexity | Tier    | What runs                                                                |
| ---------- | ------- | ------------------------------------------------------------------------ |
| 0-2        | Simple  | one fast model                                                           |
| 3-5        | Medium  | one main model (+ document context when needed)                          |
| 6-8        | Complex | planner or solver, specialist models, independent verifier, final answer |
| 9-10       | Expert  | task decomposition, up to 5 models, verification, synthesis              |

### Query-based model routing

Before anything runs, every request gets a 0-100 complexity score and one execution mode
(`backend/src/orchestration/routingPolicy.js`). A simple question never wakes every model.

| Score  | Mode   | What runs                                                             |
| ------ | ------ | --------------------------------------------------------------------- |
| 0-30   | Fast   | one model (Qwen3.5 9B, or Phi-4 mini for extraction)                  |
| 31-60  | Smart  | one specialist (DeepSeek R1 for maths and logic, Qwen3.5 for code) + an optional check |
| 61-80  | Multi  | two specialists, outputs merged by Qwen3.5, no judge                  |
| 81-100 | Expert | up to three specialists, cross-verification, one synthesis            |

Each answer shows a small chip (for example "Fast · Qwen3.5 9B · 1 model · 2.3s"); click it for the
score, task, models and verification. Settings are in the "Query-based model routing" block of
`backend/.env.example`; `QUERY_ROUTING_ENABLED=false` restores the previous behaviour. Details, examples and
measurements: [docs/QUERY_ROUTING.md](docs/QUERY_ROUTING.md).

Workflows:

- **Direct:** one model answers.
- **RAG answer:** one model answers from document context.
- **Reason + verify:** a reasoning model solves, an independent model checks (maths, aptitude).
- **Parallel compare:** independent views on each option, re-checked only if they disagree, then a judge.
- **Web + verify:** for current information.
- **Plan → execute → verify:** for bug fixes and multi-part work.
- **Code review.**
- **Document analysis.**
- **Data analysis.**
- **Multi-agent:** for expert requests.
- **Hybrid:** documents + web + reasoning.
- **Handed to existing pipelines:** computer actions go to the Windows Agent (with its approvals), and file creation goes to the document engine.

Default model roles (used only when installed, healthy and fitting the machine's memory; otherwise the next
compatible model is used automatically):

| Role                                      | Model               |
| ----------------------------------------- | ------------------- |
| Planning, final answer, general reasoning | `qwen3:14b`         |
| Fast answers, classification              | `qwen3.5:9b`        |
| Hard reasoning, maths, verification       | `deepseek-r1:14b`   |
| Repository analysis / coding agent        | `devstral:latest`   |
| Code generation, review, debugging        | `qwen2.5-coder:14b` |
| Light extraction                          | `gemma4:e4b`        |
| Second opinion                            | `granite4.2:8b`     |
| Last-resort fallback                      | `phi4-mini`         |

Guarantees:

- **Parallel only where safe.** Independent subtasks run in parallel only when memory allows (at most
  `MAX_PARALLEL_MODELS` models). Dependent subtasks always run in order. On a 6 GB GPU this is usually one model at
  a time.
- **Failures degrade gracefully.**
  - Every call has a timeout and retries.
  - A failed or slow model falls back to a compatible one.
  - If the whole workflow fails, the normal single-model answer is used.
- **Verification is bounded.** At most `MAX_VERIFICATION_LOOPS` revisions, and the checker is never the model that
  wrote the answer.
- **Nothing internal is shown.** Only the final answer streams. The "Thinking" indicator shows a safe phase
  ("Planning tasks", "Verifying answer"), never a model name or hidden reasoning.
- **Current information is never invented.** Web search is off by default. Without it, "latest / current" questions
  say plainly that current facts cannot be verified.
- **Code and tools are never run from chat.** Code fixes are parse-checked, and the answer gives the test commands.
  Risky tools always need your approval.

Settings (`backend/.env`; all optional, defaults shown):

| Variable                                                                                                 | Default                  | Effect                                                              |
| -------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------- |
| `ORCHESTRATOR_ENABLED`                                                                                   | `true`                   | `false` restores the previous single-model / answer-merge behaviour |
| `MULTI_MODEL_ENABLED`                                                                                    | `true`                   | `false` (or `ANSWER_MERGE=off`) keeps every answer on one model     |
| `MAX_PARALLEL_MODELS`                                                                                    | `3`                      | Most models loaded at the same time                                 |
| `MAX_WORKFLOW_STEPS`                                                                                     | `12`                     | Most model calls per message                                        |
| `MAX_RETRY`                                                                                              | `2`                      | Retries per model call                                              |
| `MAX_VERIFICATION_LOOPS`                                                                                 | `2`                      | Most verify → revise rounds                                         |
| `SIMPLE_COMPLEXITY_MAX` / `MEDIUM_COMPLEXITY_MAX` / `COMPLEX_COMPLEXITY_MAX`                             | `2` / `5` / `8`          | Tier thresholds                                                     |
| `ORCHESTRATOR_DEFAULT_MODEL`, `FAST_MODEL`, `REASONING_MODEL`, `ORCHESTRATOR_CODING_MODEL`, `CODE_MODEL` | see table above          | Role preferences                                                    |
| `ORCHESTRATOR_MEMORY_BUDGET_GB`                                                                          | auto (VRAM + usable RAM) | Memory available to models running at once                          |
| `WEB_SEARCH_PROVIDER` / `WEB_SEARCH_URL`                                                                 | `off`                    | `searxng` + a SearXNG URL enables current-information search        |

Measured on the development laptop (RTX 3050 6 GB, 25 GB RAM): a simple question is one model call. A complex
"solve + verify" question is three calls and takes a few minutes, because 14B models partly run on the CPU.

```powershell
cd backend
node --test src/orchestration/orchestration.test.js tests/adaptiveOrchestration.e2e.test.mjs
node scripts/orchestration-benchmark.mjs          # fake models: latency, parallel vs sequential, failure recovery
node scripts/orchestration-benchmark.mjs --live   # real local Ollama models (slow)
```

## Production build

```powershell
npm run build
npm start
```

Open `http://127.0.0.1:3001`. Express serves the compiled frontend and API from one local process.

## API

| Method | Route                          | Purpose                                                                                                                                             |
| ------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/api/upload`                  | Multipart upload (`documents`) and local indexing                                                                                                   |
| `POST` | `/api/chat`                    | NDJSON streaming chat response with retrieved sources                                                                                               |
| `GET`  | `/api/models`                  | Supported and locally installed Ollama models                                                                                                       |
| `GET`  | `/api/history`                 | Persisted conversation sessions and messages                                                                                                        |
| `GET`  | `/api/documents`               | Persisted local knowledge-library metadata                                                                                                          |
| `POST` | `/api/translate`               | English/Hindi/Tamil/Kannada/Telugu/Malayalam translation via IndicTrans2 — see [docs/translation-architecture.md](docs/translation-architecture.md) |
| `GET`  | `/api/health`                  | Local API health check                                                                                                                              |
| `GET`  | `/api/orchestration/config`    | Effective multi-model orchestration settings (signed-in users)                                                                                      |
| `GET`  | `/api/orchestration/registry`  | Installed models with capability scores, roles and memory fit                                                                                       |
| `POST` | `/api/orchestration/analyze`   | Dry run: `{ "query": "..." }` → complexity, workflow, chosen models, plan (no model is called)                                                      |
| `GET`  | `/api/orchestration/telemetry` | Recent orchestrated requests: workflow, models, timings, verification (no prompt text)                                                              |

Example chat request:

```json
{
  "message": "Summarize the main operational risks",
  "model": "llama3",
  "history": []
}
```

## Local data and security

- The API binds to loopback (`127.0.0.1`) and has no cloud AI integration.
- Startup rejects an `OLLAMA_URL` whose hostname is not loopback.
- Ollama defaults to `http://127.0.0.1:11434`.
- Uploaded originals live under `backend/storage/uploads`.
- vectors live under `backend/storage/lancedb`.
- chat history lives in `backend/storage/history.json`.
- generated runtime data is ignored by Git.
- the frontend does not import remote fonts, analytics, or third-party scripts.
- push-to-talk records a local WAV and uses Windows' installed speech engine through the loopback API; it does not fall back to network-backed recognition.

For a stricter deployment, limit filesystem permissions on `backend/storage`, use full-disk encryption, and set `FRONTEND_ORIGIN` to the exact local origin.

## Configuration

Copy `.env.example` to `.env` and adjust:

| Variable           | Default                                      |
| ------------------ | -------------------------------------------- |
| `PORT`             | `3001`                                       |
| `OLLAMA_URL`       | `http://127.0.0.1:11434`                     |
| `DEFAULT_MODEL`    | empty; choose an installed model in Settings |
| `EMBEDDING_MODEL`  | `embeddinggemma:latest` (alternative: `nomic-embed-text:latest`) |
| `MAX_FILE_SIZE_MB` | `25`                                         |
| `RAG_TOP_K`        | `5`                                          |
| `FRONTEND_ORIGIN`  | `http://localhost:5173`                      |

## Translator (IndicTrans2)

The Translator sidebar tab (English/Hindi/Tamil/Kannada/Telugu/Malayalam) is a
separate optional local service, not required for the rest of the app —
chat, RAG, and documents all work without it. See
[`docs/translation-architecture.md`](docs/translation-architecture.md) for
the full architecture, and [`indictrans-service/README.md`](indictrans-service/README.md)
for setup (requires Python 3.10+; not installed automatically).

## Tests

```powershell
npm test
```

## Folder structure

```text
chanakya/
├── backend/
│   ├── src/
│   │   ├── lib/                 # chunking and tests
│   │   ├── routes/              # upload, chat, models, history
│   │   ├── services/            # extraction, Ollama, vectors, history
│   │   ├── app.js
│   │   ├── config.js
│   │   └── server.js
│   └── storage/                 # local uploads, vectors, chat history
├── frontend/
│   ├── public/                  # Chanakya avatar
│   └── src/
│       ├── components/
│       ├── hooks/
│       ├── lib/
│       ├── App.jsx
│       └── styles.css
├── .env.example
└── package.json
```

## Desktop remediation release (8 October 2026)

Chat attachments now stay scoped to their message/conversation. Profile, workspace and local model routing controls are available in Settings; advanced knowledge and application permission management remain available.

The verified Windows release, source rationale, pass/fail evidence and remaining acceptance gaps are documented in [docs/DESKTOP_REMEDIATION_REPORT.md](docs/DESKTOP_REMEDIATION_REPORT.md). This is an unsigned release candidate tested on the development Windows PC, not a clean-machine installation certification.

```powershell
npm test
npm run test:electron
npm run electron:release -w frontend
```

The release command reuses the existing isolated offline backend dependencies and creates a fresh timestamped release-desktop output. It refuses to overwrite older release files or package user storage. Installed mutable data lives under Electron userData/backend-data, with copy-only legacy migration. No model/dependency download is implicit.

The 24 October reliability and security fixes, verification results, and repair capability limits are documented in [REPAIR_REPORT.md](REPAIR_REPORT.md). Thinking is enabled by default for capable models and can be changed in Settings → Models. Installed desktop requests now also carry an independent per-launch client key.
