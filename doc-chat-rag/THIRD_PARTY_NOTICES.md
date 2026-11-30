# Third-Party Open-Source Notices

Chanakya AI (`doc-chat-rag`) incorporates open-source software components governed by their respective permissive licenses. No AGPL/GPL copyleft dependencies are bundled in the core backend or Python Document Intelligence worker.

---

## 1. Backend Node.js Dependencies (`backend/package.json`)

| Package | License |
|---|---|
| `@lancedb/lancedb` | Apache-2.0 |
| `better-sqlite3` | MIT |
| `cors` | MIT |
| `dotenv` | BSD-2-Clause |
| `exceljs` | MIT |
| `express` | MIT |
| `express-rate-limit` | MIT |
| `helmet` | MIT |
| `jszip` | MIT / GPL-3.0 (used under MIT) |
| `mammoth` | BSD-2-Clause |
| `multer` | MIT |
| `pdf-parse` | MIT |
| `read-excel-file` | MIT |
| `tesseract.js` | Apache-2.0 |

## 2. Frontend Dependencies (`frontend/package.json`)

| Package | License |
|---|---|
| `axios` | MIT |
| `framer-motion` | MIT |
| `lucide-react` | ISC |
| `react` / `react-dom` | MIT |
| `react-markdown` | MIT |
| `tailwindcss` / `autoprefixer` / `postcss` | MIT |
| `vite` / `@vitejs/plugin-react` | MIT |
| `zustand` | MIT |

## 3. Python Document Intelligence Worker (`backend/pyworker/requirements.txt`)

| Package | License |
|---|---|
| `pypdfium2` | Apache-2.0 / BSD-3-Clause |
| `pypdf` | BSD-3-Clause |
| `pdfplumber` | MIT |
| `onnxruntime` | MIT |
| `rapidocr-onnxruntime` | Apache-2.0 |
| `Pillow` | MIT-CMU / HPND |
| `python-docx` | MIT |
| `openpyxl` | MIT |
| `xlsxwriter` | BSD-2-Clause |
| `python-pptx` | MIT |
| `pandas` / `numpy` | BSD-3-Clause |
| `reportlab` | BSD |
| `defusedxml` | PSF-2.0 |

## 4. Optional IndicTrans2 Translation Sidecar (`indictrans-service/requirements.txt`)

| Package | License |
|---|---|
| `torch` | BSD-3-Clause |
| `fastapi` / `pydantic` / `uvicorn` | MIT / BSD-3-Clause |
| `transformers` / `huggingface_hub` / `sentencepiece` | Apache-2.0 |
| `IndicTransToolkit` / AI4Bharat IndicTrans2 | MIT |

## 5. Separately Installed Local AI Models (Not Bundled)

Local LLM and embedding weights executed via **Ollama** (e.g., Qwen, Gemma, DeepSeek, Granite, Phi, Nomic Embed) and translation weights downloaded for **IndicTrans2** are downloaded separately by the customer and remain subject to their respective upstream model licenses.
