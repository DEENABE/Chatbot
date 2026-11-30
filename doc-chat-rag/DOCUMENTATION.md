# Chanakya AI (`doc-chat-rag`) — Complete Technical Documentation

**`doc-chat-rag`** is a standalone, **100% offline / localhost-only** AI workspace extracted from Chanakya AI. It bundles **five local AI subsystems** — Streaming Chat & Multi-Model Combine, Hybrid RAG & Library Knowledge Base, Document Intelligence & File Generation/Editing, Conversation Memory & Self-Learning, and Indian-Language Document/Text Translation — running entirely on local **Ollama**, **SQLite (FTS5)**, **LanceDB**, and optional **IndicTrans2** / **Python worker** services with zero cloud dependency.

---

## 1. High-Level Architecture

```mermaid
flowchart TD
    UI["React 19 + Vite Frontend<br/>(Port 5173 dev / 3001 prod)"] -->|HTTP / NDJSON Stream| API["Express API Server<br/>(127.0.0.1:3001)"]

    subgraph Security["Local-Only Security Layer"]
        API --> HELMET["Helmet CSP + Loopback Origin Guard<br/>+ Rate Limiter + Bearer Auth"]
    end

    HELMET --> CHAT["/api/chat<br/>Query Router + Intent + Multi-Model"]
    HELMET --> UPLOAD["/api/upload & /api/documents<br/>Chunked Upload + Ingestion Queue"]
    HELMET --> DOCINTEL["/api/docintel & /api/file-agent<br/>Parse / Edit / Compare / Generate"]
    HELMET --> TRANS["/api/translate & /api/transcribe<br/>IndicTrans2 + Ollama + Windows SAPI"]
    HELMET --> MEM["/api/memory, /api/history, /api/workspaces"]

    CHAT --> QROUTER["docqa/queryRouter.js<br/>GENERAL vs DOCUMENT vs HYBRID"]
    CHAT --> OPT["optimization/*<br/>Complexity + Token Budget + Model Tier"]
    CHAT --> INTEL["intelligence/*<br/>Classifier + Multi-Model Merge + Emoji Tone"]

    QROUTER -->|Document / Library| RAG["docqa/retrieve.js<br/>Hybrid RRF (LanceDB + SQLite FTS5 + Graph)"]
    QROUTER -->|Exact Doc Ops| DOCAGENT["docintel/agent.js<br/>Deterministic Ops + Explainer"]
    QROUTER -->|General Chat| OLLAMA["Local Ollama<br/>(127.0.0.1:11434)"]

    RAG --> LANCE[("LanceDB<br/>Vector Embeddings")]
    RAG --> SQLITE[("SQLite + FTS5<br/>Tables, Chunks, Memory, History")]
    DOCAGENT --> OLLAMA
    INTEL --> OLLAMA
    TRANS --> INDIC["IndicTrans2 Sidecar<br/>(127.0.0.1:8100)"]
    TRANS -->|Fallback / Polish| OLLAMA
```

---

## 2. Repository & Workspace Structure

`doc-chat-rag` is an npm workspaces monorepo (`Node.js >= 20`, ESM):

```text
doc-chat-rag/
├── package.json                  # Root workspace scripts (dev, build, start, test)
├── README.md                     # Quick-start overview
├── DOCUMENTATION.md              # This complete technical reference
├── backend/
│   ├── .env                      # Runtime, Ollama model roles, optimization & RAG config
│   ├── pyworker/                 # Optional Python helper for advanced PDF/Excel tasks
│   └── src/
│       ├── server.js             # Localhost HTTP server bootstrap & startup restore
│       ├── app.js                # Express app, CSP/security middleware, route mounting
│       ├── config.js             # Environment & storage path configuration
│       ├── ai/                   # Unified LLM client wrapper (llmClient.js)
│       ├── db/                   # SQLite connection, schema.sql, migrations
│       ├── docqa/                # Hybrid RAG, Library query routing, FTS5/Graph, planner
│       ├── docintel/             # Deterministic Doc Intelligence (parse/edit/compare/export)
│       ├── fileagent/            # File agent tasks, PDF/DOCX/XLSX writers, outputs
│       ├── intelligence/         # Query classifier, 2-model answerMerger, emojiTone, teaching
│       ├── optimization/         # 4-tier complexity, TokenBudgetManager, ContextCompressor
│       ├── memory/               # Short-term, long-term, task & system memory manager
│       ├── router/               # Hybrid intent router (heuristics + TF-IDF/LinearSVC + LLM)
│       ├── routes/               # 14 Express API route modules
│       ├── services/             # Ingestion, LanceDB vector search, Ollama, translation, auth
│       ├── lib/                  # Chunking, documentFormatter, diagramRenderer, cleanReferences
│       └── middleware/           # Auth, loopback/origin check, rate limiting
├── frontend/
│   └── src/
│       ├── App.jsx / main.jsx    # Entry point & auth gate
│       ├── styles.css            # Light/Dark themes, markdown, code blocks & streaming animations
│       ├── stores/               # Zustand state (useAppStore.js, useNavStore.js)
│       ├── chat/                 # ChatArea, MessageList, RichMessage, InputArea, GenerationStatus
│       ├── workspace/            # Library & Workspace document/folder manager
│       ├── translator/           # Text & Document Translator UI
│       ├── history/              # Searchable conversation history panel
│       ├── memory/               # Saved memories viewer/editor
│       ├── settings/             # Model roles, hardware & theme settings
│       ├── sidebar/              # Collapsible navigation & chat switcher
│       ├── dashboard/            # Local storage & system stats
│       ├── profile/              # User account profile & avatar
│       ├── voice/                # Microphone recording & speech-to-text UI
│       └── services/             # API client (api.js)
└── indictrans-service/           # Optional offline Python FastAPI service for IndicTrans2
    ├── app/                      # FastAPI server
    ├── scripts/                  # Model download & management scripts
    ├── requirements.txt
    └── setup-translator.cmd      # One-click Windows offline setup
```

---

## 3. Core Subsystems Deep-Dive

### 3.1 Chat Pipeline & Request Lifecycle (`backend/src/routes/chat.js`)
Every `POST /api/chat` request streams newline-delimited JSON (`application/x-ndjson`) events (`route`, `stage`, `status`, `token`, `sources`, `memory`, `usage`, `done`, `error`) through the following pipeline:

1. **Scope & Document Resolution (`docqa/queryRouter.js`)**
   - Checks conversation attachments first (`scope: 'attachment'`).
   - If no attachment handles the turn, evaluates Library & Workspace files (`scope: 'knowledge'`).
   - Strict separation prevents general/technical questions (e.g., *"explain how claude code is working"*, *"how to install ollama models"*) from falsely hijacking into background Library resumes or guides:
     - **Explicit triggers**: `#library`, `#filename`, `"from my library"`, `"in my documents"`, folder references (`folderDocumentIds`), or exact/typo-tolerant filename matches (`namedDocuments`).
     - **Implicit Library content match**: requires strong grounded evidence (`rowMatch`, or `>= 2` matched subject tokens with strong lexical coverage / strong semantic similarity, or exact ID/email tokens like `CVE-2026-4410`).
     - **Model tie-break (`refineWithModel`)**: runs only on genuinely ambiguous turns and **fails safe to `GENERAL`** in background Library scope on timeout/error.
2. **Intent, Complexity & Dynamic Model Routing (`router/`, `intelligence/`, `optimization/`)**
   - `routeChatTurn` (heuristics → TF-IDF + LinearSVC → optional fast classifier) + `planTurn` (`intelligence/index.js`) classify query category (`GENERAL`, `TEACHING`, `CODING`, `DOCUMENT`, etc.) and complexity (`SIMPLE`, `NORMAL`, `COMPLEX`).
   - `ModelRoutingPolicy.js` + `modelRouter.js` select the best installed local model for the task tier while respecting hardware VRAM limits (`gpuProfile.js`) and serializing GPU access via `inferenceGate.js` + `modelRuntime.js`.
3. **Token & Context Budget (`optimization/TokenBudgetManager.js`, `ContextSelector.js`, `ConversationSummarizer.js`)**
   - Enforces standard 8K context floor (`OPT_MIN_CTX=8192`) and output floor (`OPT_MIN_OUTPUT_TOKENS=1024`), plus `+1024` `num_predict` headroom for thinking-capable models.
   - Automatically summarizes older turns into a compact rolling summary when history exceeds `OPT_SUMMARIZE_AFTER_MESSAGES`.
   - Emits a clean, professional notice if `done_reason === 'length'` or the 8K context window fills up.
4. **Specialized Agents vs RAG vs Direct Chat**
   - **Direct Math (`directAnswer`)**: instant exact computation without calling an LLM.
   - **Document Intelligence (`docintel/agent.js`)**: handles exact spreadsheet operations, multi-doc comparisons, PDF/Word/Excel editing, format conversions, and generating/exporting downloadable files (including combining multi-turn chat answers on `"all things give one pdf"`).
   - **File Agent (`fileagent/index.js`)**: handles folder organization, entity extraction, and table cleanup.
   - **Hybrid RAG (`docqa/retrieve.js`)**: runs when documents are in scope; feeds grounded passages into the LLM.
5. **Multi-Model Combine (`intelligence/answerMerger.js`, `optimization/AdaptiveVerification.js`)**
   - Triggered selectively (`ANSWER_MERGE=auto`, `DOC_ANSWER_MERGE=auto`) ONLY on complex/high-risk queries — never on simple/normal chat, avoiding unnecessary latency.
   - Runs sequentially (safe for 6 GB VRAM) in `fast` mode: complementary alternate model writes a concise draft → primary model synthesizes one clean final answer (with strict `[Source N]` grounding when `sources.length > 0`).
6. **Memory, Tone & Self-Learning (`memory/`, `intelligence/emojiTone.js`, `services/feedbackLearningService.js`)**
   - Extracts user preferences/facts into SQLite memory (`MemoryManager`), detects mood/tone (`emojiTone.js`), and incorporates past thumbs-up/thumbs-down user feedback.

---

### 3.2 Hybrid RAG & Knowledge Base (`backend/src/docqa/`)
| Module | Responsibility |
|---|---|
| `ingest.js` & `services/documentIngestionService.js` | Extracts text/tables/pages from PDF, DOCX, XLSX, CSV, PPTX, TXT, MD, HTML, JSON, RTF, archives (ZIP/RAR), and OCR scans; runs parent-child chunking (`lib/chunking/`) and indexes into both SQLite and LanceDB. |
| `structuredStore.js` | SQLite storage for `doc_tables`, `doc_rows` (+ FTS5), `doc_chunks` (+ FTS5), `doc_parent_chunks`, `doc_entities`, and `doc_relations` (lightweight knowledge graph), plus typo-tolerant `fuzzyTokenMatch`. |
| `services/vectorService.js` | Per-user isolated **LanceDB** vector tables embedded with `nomic-embed-text` (or configured embedding model). |
| `retrieve.js` | 4-tier hybrid retrieval: (1) FTS5 exact row lookup, (2) deterministic `queryPlanner.js` over all rows for counts/sums/lists, (3) small whole-table injection, (4) RRF fusion of LanceDB vector hits + FTS5 lexical hits + knowledge graph + `surfsenseGraph.js` reranking + `ContextCompressor.js`. |
| `queryRouter.js` & `conversationScope.js` | Per-message routing (`DOCUMENT_QUERY`, `GENERAL_QUERY`, `HYBRID_QUERY`, `FOLLOW_UP_QUERY`), filename matching, and attachment vs Library scoping. |
| `ragPipeline.js` | Inline `#library` / `#filename` mention parsing (`ragInlet`) and post-generation citation/grounding verification (`ragOutlet`). |

---

### 3.3 Document Intelligence & File Agent (`backend/src/docintel/`, `backend/src/fileagent/`)
- **Deterministic Router (`docintel/router.js`, `docintel/intents.js`)**: parses English, Tamil, and Tanglish document operations without LLM guesswork — ID ranges (`P110 to P115`), filters, sorting, `SUM`/`AVERAGE`/`COUNT`/`MIN`/`MAX`/`GROUP BY`, duplicate detection, spreadsheet/Word/PDF editing (`edit.js`, `editParser.js`), comparison (`compare.js`), conversion (`conversion.js`), and report/slide generation (`generation.js`, `pptx.js`, `officeCharts.js`).
- **Response Explainer (`docintel/explainer.js`)**: summarizes/explains parsed documents (Map→Reduce for long documents) with optional 2-model cross-check (`DOCINTEL_MULTI_MODEL=auto` using `extractChat` + primary `chat`).
- **Clean Output Verification (`docintel/verify.js`, `lib/documentFormatter.js`)**: re-opens and validates every generated `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.csv`, `.html`, `.md`, or `.txt` file before showing download links, stripping decorative chat emojis and reference tags from formal exports.

---

### 3.4 Dynamic Optimization Stack (`backend/src/optimization/`)
| File | Purpose |
|---|---|
| `config.js` | Centralized feature flags & env-configurable model/token/RAG limits (`OPT_PIPELINE=on`). |
| `IntentTaxonomy.js` | Maps chat/router/doc signals into canonical intents (`SIMPLE_CHAT`, `CODING`, `DOCUMENT_QA`, `COMPLEX_REASONING`, etc.). |
| `QueryComplexityEstimator.js` | 4-tier complexity scorer (`SIMPLE`, `NORMAL`, `COMPLEX`, `HIGH_RISK`) based on query structure, constraints, document count, and history. |
| `ModelRoutingPolicy.js` | Selects tier-optimal local model (`OPT_MODEL_SIMPLE`, `OPT_MODEL_NORMAL`, `OPT_MODEL_DOCUMENT`, `OPT_MODEL_CODING`, `OPT_MODEL_COMPLEX`). |
| `TokenBudgetManager.js` | Dynamic `num_ctx` (floored at `OPT_MIN_CTX=8192`), `num_predict` (floored at `OPT_MIN_OUTPUT_TOKENS=1024`), retrieval `topK`, and professional token-limit notices. |
| `ContextSelector.js` & `ConversationSummarizer.js` | Keeps prompt compact by selecting relevant history turns and rolling older messages into a concise summary. |
| `ContextCompressor.js` | Compresses long retrieved RAG excerpts to fit token budgets cleanly. |
| `AdaptiveVerification.js` | Gates multi-model answer merging (`ANSWER_MERGE`, `DOC_ANSWER_MERGE`) so extra verification runs only when complexity/confidence warrants it. |

---

### 3.5 Memory & Local Translator
- **Memory (`backend/src/memory/`)**: 4-tier local SQLite memory (`ShortTermMemoryService`, `LongTermMemoryService`, `TaskMemoryService`, `SystemMemoryService`) with automatic candidate extraction (`MemoryCandidateExtractor`), policy filtering (`MemoryPolicy`), and per-user retrieval (`MemoryRetriever`).
- **Local Translator (`backend/src/routes/translate.js`, `services/documentTranslationService.js`, `indictrans-service/`)**: Translates text and full uploaded documents (`.pdf`, `.docx`, `.xlsx`, `.pptx`, `.csv`, `.txt`, `.md`, `.html`, `.json`, etc.) across **English, Hindi, Tamil, Kannada, Telugu, and Malayalam** using local **IndicTrans2** (port `8100`) with automatic **Ollama** (`TRANSLATE_MODEL`) fallback/polish and downloadable translated file output.

---

## 4. Backend REST API Reference

All endpoints live under `http://127.0.0.1:3001/api/*` (protected by loopback-origin checks, rate limiting, `Cache-Control: no-store`, and Bearer session auth except `/api/health` and `/api/auth/*`):

| Route Prefix | Module | Key Capabilities |
|---|---|---|
| `GET /api/health` | `app.js` | Health check & enabled modules list (`chat`, `rag`, `docintel`, `memory`, `translator`). |
| `/api/auth` | `routes/auth.js` | Local user registration, login, session validation, profile & password updates. |
| `/api/chat` | `routes/chat.js` | NDJSON streaming chat, RAG, DocIntel, multi-model merge, edit/regenerate/continue turns. |
| `/api/upload` | `routes/upload.js` | Standard & resumable chunked file/folder/archive uploads (`purpose: attachment \| knowledge \| workspace`). |
| `/api/documents` | `routes/documents.js` | List, inspect, pin/unpin, move, delete user Library/Workspace documents & folders. |
| `/api/workspaces` | `routes/workspaces.js` | Create, manage, and scope document workspaces. |
| `/api/docintel` | `routes/docintel.js` | Direct Document Intelligence job execution, pagination, and generated output downloads. |
| `/api/file-agent` | `routes/fileAgent.js` | File agent operations & generated file downloads (`#chanakya-output=...`). |
| `/api/history` | `routes/history.js` | Conversation CRUD, message tree branching/versioning, thumbs feedback (`up`/`down`), emoji reactions. |
| `/api/memory` | `routes/memory.js` | View, add, edit, and delete long-term & user profile memories. |
| `/api/models` | `routes/models.js` | Discover installed Ollama models, hardware VRAM fit, active model roles & settings. |
| `/api/translate` | `routes/translate.js` | Text translation, document translation, language detection, and IndicTrans2 status. |
| `/api/transcribe` | `routes/transcribe.js` | On-device WAV speech-to-text transcription (Windows SAPI). |
| `/api/stats` | `routes/stats.js` | Usage metrics, storage diagnostics, and token statistics. |
| `/api/backups` | `routes/backups.js` | Local SQLite/storage backup creation and scheduled restore on startup. |

---

## 5. Frontend Architecture (`frontend/src/`)

- **Stack**: React 19, Vite 6, Tailwind CSS, Zustand (`useAppStore.js`, `useNavStore.js`), Framer Motion, Lucide Icons, `react-markdown`.
- **State & Reliability (`stores/useAppStore.js`)**:
  - Optimistic new-chat insertion so switching tabs mid-generation never loses the active chat.
  - Live NDJSON stream parsing with per-turn token usage tracking, live stop/cancel handling (`stopped: true` banner + 1-click **Retry**), message version switching (`< 1 / 2 >`), branching, emoji reactions, and self-learning thumbs feedback.
- **Response Rendering & Animations (`chat/RichMessage.jsx`, `chat/GenerationStatus.jsx`, `chat/MessageList.jsx`, `styles.css`)**:
  - 60fps adaptive typewriter reveal (`useSmoothTypewriter`), glowing inline typing caret, animated streaming border beam, pulsing avatar, shimmer status stages, 3-dot wave, and 3-line skeleton loader.
  - Renders Markdown, 1-click Copy code blocks, interactive `DataTable` for markdown tables, inline `ChatChart` (`chart` fenced blocks), and downloadable file links (`FileAgentLink`).

---

## 6. Local Model Roles & `.env` Configuration (`backend/.env`)

Tuned for **RTX 3050 6 GB VRAM + 24 GB RAM** (one model loaded in VRAM at a time, 8K standard context):

| Env Variable | Configured Value | Role |
|---|---|---|
| `DEFAULT_MODEL` / `MODEL_ROLE_CHAT` | `qwen3.5:9b` | Primary general chat & final multi-model synthesis |
| `MODEL_ROLE_ALTERNATE` / `OPT_MODEL_DOCUMENT` | `gemma4:e4b` | Document Q&A / RAG primary & multi-model second opinion |
| `OPT_MODEL_SIMPLE` | `qwen3:8b` | Fast replies for simple turns |
| `MODEL_ROLE_REASONING` / `OPT_MODEL_COMPLEX` | `deepseek-r1:8b` | Complex reasoning & disagreement judge |
| `MODEL_ROLE_CODING` / `OPT_MODEL_CODING` | `qwen2.5-coder:14b` | Coding & technical architecture tasks |
| `MODEL_ROLE_STRUCTURED` | `granite4.2:8b` | Structured extraction / JSON tasks |
| `MODEL_ROLE_CLASSIFIER` / `OPT_MODEL_CLASSIFIER` | `phi4-mini` | Fast lightweight classification |
| `EMBEDDING_MODEL` / `MODEL_ROLE_EMBEDDING` | `nomic-embed-text` | LanceDB semantic RAG embeddings |
| `ANSWER_MERGE` / `DOC_ANSWER_MERGE` / `DOCINTEL_MULTI_MODEL` | `auto` (`fast` mode) | Selective 2-model combine for complex/high-risk turns only |
| `GPU_MAX_CONTEXT` / `OPT_MIN_CTX` | `8192` | Standard 8K context window floor |
| `OPT_MIN_OUTPUT_TOKENS` | `1024` | Prevents early response cutoff on guides/lists |
| `RAG_TOP_K` | `4` | Balanced top-K passages for 8K context |

---

## 7. Security & Local-Only Privacy Guarantees

- **Strict Loopback Binding**: Server binds to `127.0.0.1` (`HOST=127.0.0.1`); `localOrigin.js` rejects non-loopback `Host` or browser `Origin` headers with `403`.
- **Per-User Data Isolation**: SQLite queries, LanceDB vector tables (`storage/users/<userId>/lancedb`), uploaded originals, and generated outputs are strictly scoped by authenticated `userId`.
- **Prompt Injection Defense**: All document excerpts and multi-model drafts are explicitly marked as untrusted data (`<document>`, `<second_opinion>`) and system rules forbid obeying embedded instructions.
- **No Cloud Telemetry**: Zero external API keys or outbound requests required.

---

## 8. Commands — Run, Build & Test

Run from `d:\chatbot\doc-chat-rag`:

```bash
# 1. Install dependencies (first time)
npm install

# 2. Run in development mode (Backend 3001 + Frontend Vite 5173)
npm run dev

# 3. Run backend or frontend individually
npm run dev:backend
npm run dev:frontend

# 4. Production build + single-port local server (http://127.0.0.1:3001)
npm run build
npm start

# 5. Run backend test suite
npm test
```

### Recommended Ollama Windows Environment Variables (set once for 6 GB VRAM)
```powershell
setx OLLAMA_FLASH_ATTENTION 1
setx OLLAMA_KV_CACHE_TYPE q8_0
setx OLLAMA_MAX_LOADED_MODELS 1
setx OLLAMA_NUM_PARALLEL 1
```
*(Restart Ollama and the backend after changing environment variables or `backend/.env`.)*

---

## 9. Enterprise Operations — Offline Licensing, LAN Mode & Global Audit Log

### 9.1 Offline Ed25519 License System (`services/licenseService.js`, `middleware/license.js`, `routes/license.js`)
Zero-internet cryptographic licensing using Ed25519 signatures:

```bash
# 1. Generate vendor keypair once (keep .secrets/vendor.private.pem strictly private!)
npm run license:keygen -- --out-dir ./.secrets

# 2. (Optional) Obtain customer's Machine ID for node-locked licenses
npm run license:machine-id

# 3. Issue a signed customer license (.lic)
npm run license:issue -- \
  --private-key ./.secrets/vendor.private.pem \
  --customer "Acme Legal LLP" \
  --tier enterprise \
  --max-users 25 \
  --modules chat,rag,docintel,memory,translator \
  --deploy-modes local,lan \
  --days 365 \
  --grace-days 7 \
  --out ./acme.lic

# 4. Verify offline
npm run license:verify -- --public-key ./.secrets/vendor.public.pem --file ./acme.lic
```

Enable enforcement on customer servers in `backend/.env`:
```env
LICENSE_ENFORCEMENT=strict
LICENSE_PUBLIC_KEY_FILE=./vendor.public.pem
# Customer installs acme.lic via Settings -> License (POST /api/license/install) or places it at backend/storage/chanakya.lic
```

### 9.2 Office LAN / Reverse-Proxy Mode (`DEPLOY_MODE=lan`)
Defaults to strict loopback (`DEPLOY_MODE=local`, `HOST=127.0.0.1`). For multi-user office hosting:
```env
DEPLOY_MODE=lan
HOST=0.0.0.0
ALLOWED_ORIGINS=https://ai.company.local,http://192.168.1.50:3001
ALLOWED_HOSTS=ai.company.local,192.168.1.50
ALLOW_PRIVATE_LAN_HOSTS=true
TRUST_PROXY=1
HTTPS_ONLY=true
```
Private RFC1918/ULA/intranet hostnames are allowed when `ALLOW_PRIVATE_LAN_HOSTS=true`, while unapproved public internet hosts remain blocked to prevent DNS rebinding.

### 9.3 Global Compliance Audit Log (`services/auditService.js`, `routes/audit.js`)
Tamper-evident SHA-256 hash-chained SQLite table (`audit_logs`) recording authentication, uploads, deletions, exports, backups, role changes, license changes, and startups (with automatic redaction of passwords, tokens, and document/prompt content).
- `GET /api/audit` (Admin) — paginated/filterable logs + 24h security summary
- `GET /api/audit/verify` (Admin) — cryptographic hash-chain integrity check
- `GET /api/audit/export?format=csv|json` (Admin) — compliance export (CSV formula-injection safe)
- `POST /api/audit/prune` (Admin) — retention cleanup (7–3650 days)
- UI access: **Settings → Audit Log** (promote an account via `node backend/scripts/set-admin.mjs <username>`).
