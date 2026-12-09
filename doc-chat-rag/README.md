# Chanakya AI — Document Intelligence, RAG, Chat & Translator (Office Bundle)

Standalone localhost bundle split from Chanakya AI, containing **all four local AI modules**:

- **Document Intelligence (`backend/src/docintel/`, `backend/src/fileagent/`, `backend/pyworker/`)** — exact spreadsheet analysis, PDF/Word/PowerPoint/CSV/Excel parsing & OCR, charts, report & document generation/conversion, dataset comparison/audit/edit, folder/project analysis, and paginated results.
- **RAG & Knowledge Base (`backend/src/docqa/`, `backend/src/services/vectorService.js`, `backend/src/lib/chunking/`)** — LanceDB vector search + SQLite structured table store, resumable chunked file & folder uploads (click or drag-and-drop), ZIP/RAR archive extraction, folder hierarchy scoping, multi-document QA, and grounded citation verification.
- **Chatting & Chat Memory (`backend/src/routes/chat.js`, `backend/src/memory/`, `backend/src/intelligence/`, `backend/src/routes/history.js`)** — streaming Ollama chat, automatic model routing, multi-model answer merging, conversation branching/editing/regeneration, earlier-chat recall, long-term/short-term memory, and voice input.
- **Local Translator & Document Translation (`backend/src/routes/translate.js`, `backend/src/services/documentTranslationService.js`, `frontend/src/translator/TranslatorPanel.jsx`, `indictrans-service/`)** — translate text or **any uploaded document** (PDF, Word, Excel, PowerPoint, CSV, TSV, TXT, MD, RTF, HTML, XML, JSON, YAML) between **English, Hindi, Tamil, Kannada, Telugu, and Malayalam**; returns the translated response immediately AND generates downloadable translated documents (`.docx`, `.pdf`, `.xlsx`, `.pptx`, `.txt`, `.md`, `.html`, `.csv`, `.json`). Works in both the dedicated **Translator** tab and directly in **Chat** when attaching documents.

### Adaptive multi-model orchestration

Chat and document Q&A use the same adaptive orchestrator as the desktop app (`backend/src/orchestration/`).

- **Simple questions:** answered by one fast model.
- **Complex questions:** the orchestrator picks a workflow and runs it with capability-matched models, then a
  different model checks the result, and one final answer streams. The workflows are:
  - reason + verify;
  - parallel compare;
  - plan → execute → verify;
  - document or data analysis;
  - web + verify.
- **Settings:** see the "Adaptive Multi-Model Orchestration" block in `backend/.env.example`. Set
  `ORCHESTRATOR_ENABLED=false` for the previous behaviour.
- **Diagnostics:** under `/api/orchestration/*` (requires the `chat` licence module):
  - `config`
  - `registry`
  - `analyze` (dry run)
  - `telemetry`
  - `models` (routing model registry and the embedding index status)

### Query-based model routing

Every request gets a 0-100 complexity score and one execution mode (`backend/src/orchestration/routingPolicy.js`):
**Fast** (0-30, one model), **Smart** (31-60, one specialist + optional check), **Multi** (61-80, two specialists,
no judge) or **Expert** (81-100, up to three models with cross-verification). Each answer shows a small chip with
the mode, model, model count and time. See the "Query-based model routing" block in `backend/.env.example`
(`QUERY_ROUTING_ENABLED=false` restores the previous behaviour) and [QUERY_ROUTING.md](QUERY_ROUTING.md).

Document search uses **EmbeddingGemma** (`EMBEDDING_MODEL=embeddinggemma:latest`), with `nomic-embed-text` as the
alternative. Each embedding model has its own index; after a switch, existing chunks are re-embedded in the
background and search keeps using the previous index until the new one is complete.

## Prerequisites

- **Node.js 20+**
- **Ollama** running locally on `http://127.0.0.1:11434` (with at least one chat model and `embeddinggemma` for RAG embeddings; `nomic-embed-text` is the alternative)
- *(Optional, recommended for best offline Indian-language translation)* **IndicTrans2** — double-click `indictrans-service\setup-translator.cmd` once on the target PC (or copy your `models\` folder into `indictrans-service\models\` first for offline setup). Even without IndicTrans2 installed, the Translator works immediately using your local Ollama model automatically!
- *(Optional, recommended for advanced Excel/PDF Document Intelligence)* **Python 3.10+** — run `backend\pyworker\setup-pyworker.cmd`

## Quick Start (Office / Localhost)

```bash
cd doc-chat-rag
npm install
```

### Development (runs all 4 modules — Chat, RAG, Doc Intelligence & Translator)

```bash
npm run dev
```

- Frontend UI: `http://localhost:5173`
- Backend API: `http://127.0.0.1:3001`
- IndicTrans2 (auto-started automatically by the backend if installed, otherwise seamless Ollama fallback): `http://127.0.0.1:8100`

### Production (single localhost server)

```bash
npm run build
npm start
```

- App & API served together at `http://127.0.0.1:3001`

## Tests

```bash
npm test
```
