# Clausify — Contract & Vendor Risk Analyzer

Upload a vendor contract PDF, and Clausify flags the clauses that deviate from your organisation's safe template — unlimited liability, auto-renewal traps, one-sided termination — with the exact excerpt highlighted in the PDF and a safer rewrite suggested for each finding.

Every excerpt the AI proposes is verified against the extracted contract text (fuzzy match ≥ 0.95) before it is shown. Quotes that cannot be verified are discarded, so findings always point at real text on a real page.

![Associate review workspace](screenshots/claymorphism/associate_review.png)
![Associate dashboard](screenshots/claymorphism/associate_dashboard.png)
![Partner safe templates](screenshots/claymorphism/partner_templates.png)
![Login](screenshots/claymorphism/login.png)

## How it works

```mermaid
flowchart LR
    UI[Frontend<br/>Vanilla JS + Bootstrap + PDF.js] -->|JWT| API[Backend gateway<br/>Node 20 / Express]
    API -->|SQL| DB[(PostgreSQL 16<br/>+ pgvector)]
    API -->|X-Internal-Key| AI[AI service<br/>FastAPI]
    AI -->|chunks + embeddings| DB
    AI -->|cosine retrieval| DB
```

1. **Ingest.** The AI service extracts text page by page (PyPDF2). PDFs with under 200 extractable characters are rejected as scanned documents (HTTP 422). Text is split into page-bounded chunks (1500 chars, 150 overlap) so every chunk knows its page.
2. **Retrieve.** Chunks are embedded (1536-dim) and stored in pgvector. For each of the 10 benchmark clause types, the closest contract chunks are retrieved by cosine similarity against the safe template clause.
3. **Analyse.** A deterministic rule engine plus an LLM reasoner (mock by default, OpenAI optional) produce findings per clause type. Each finding's quote is verified against the retrieved chunks; unverified quotes are dropped.
4. **Score.** Findings are weighted (LOW 1, MEDIUM 3, HIGH 5, multiplied by a per-clause weight) into a 0–100 risk score with LOW / MEDIUM / HIGH bands.
5. **Review.** Associates inspect findings in a split-screen PDF workspace, accept or dismiss them, and escalate to a partner for approval. Every state change is audit-logged.

## Tech stack

| Layer | Stack |
|---|---|
| Frontend | HTML/CSS, Bootstrap 5.3, vanilla JS (ES modules), PDF.js, Chart.js — served statically by the backend |
| Backend | Node.js 20, Express 4, `pg`, JWT + bcryptjs, multer uploads, helmet, rate limiting |
| AI service | Python 3.11, FastAPI, psycopg 3 + pgvector, PyPDF2, LangChain text splitters, tenacity |
| Database | PostgreSQL 16 + pgvector (13 tables, HNSW cosine index, 1536-dim embeddings) |
| Providers | Mock embedder/LLM by default (deterministic, no API key needed); OpenAI (`text-embedding-3-small`, `gpt-4o-mini`) via env vars |

## Setup

Prerequisites: Docker (for PostgreSQL + pgvector), Node.js 20+, Python 3.11+.

### Option A: Docker Compose (all services)

```bash
docker compose up -d
```

- Web UI + API: http://localhost:3000
- AI service: http://localhost:8000 (health at `/health`)
- Database: localhost:5432 (`legal_risk_analyzer`)

Schema and seed data load automatically on first database start (`db/schema.sql`, `db/seed.sql`).

### Option B: Local development

```bash
# 1. Database
docker run -d --name legal_risk_db -p 5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=legal_risk_analyzer pgvector/pgvector:pg16

# 2. Backend: install, migrate, seed
cd backend
cp .env.example .env
npm install
npm run db:migrate
npm run seed

# 3. AI service
cd ../ai-service
cp .env.example .env
pip install -r requirements.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload

# 4. Backend + frontend
cd ../backend
npm start
```

Open http://localhost:3000. On Windows, `run.bat` starts everything (database check, migrations, both services) via `scripts/start_all.js`; `stop.bat` shuts it down.

### Demo accounts (seeded)

| Role | Email | Password |
|---|---|---|
| Associate | associate@demo.com | Demo@123 |
| Partner | partner@demo.com | Demo@123 |
| Admin | admin@demo.com | Demo@123 |

Try it: log in as Associate, upload `samples/contract_risky_1.pdf` against the "Standard Safe Vendor Template v1", and open the review workspace.

## Environment variables

Backend (`backend/.env`): `PORT` (3000), `DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN` (8h), `AI_SERVICE_URL` (http://localhost:8000), `INTERNAL_API_KEY`, `CORS_ORIGIN` (http://localhost:3000), `UPLOAD_DIR`, `MAX_UPLOAD_MB` (20).

AI service (`ai-service/.env`): `DATABASE_URL`, `INTERNAL_API_KEY` (must match backend), `EMBEDDING_PROVIDER` / `LLM_PROVIDER` (`mock` or `openai`), `OPENAI_API_KEY`, `EMBEDDING_MODEL`, `LLM_MODEL`, `EMBEDDING_DIM` (1536), `TOP_K` (4), `ANALYZE_BATCH_SIZE`, `ANALYZE_BATCH_DELAY_MS`, `UPLOAD_DIR`.

## Tests

Both suites need a **live, migrated and seeded PostgreSQL** — the backend tests drive the real Express app against the database (seeded demo accounts), and the AI-service ingest/end-to-end tests write to the database directly. Start the database first:

```bash
docker compose up -d db
cd backend && npm run db:migrate && npm run seed
```

Then run the suites:

```bash
cd backend && npm test        # Jest: 10 files, 68 test cases
cd ai-service && pytest       # Pytest: 8 files, 30 tests
```

Backend tests cover auth, RBAC, workflow state machine, multi-tenancy, reports, SSE progress, and PDF quote matching. AI-service tests cover chunking, embeddings, ingest, rules, scoring, quote verification, and an end-to-end analysis.

## Key design decisions

- **Quote verification before display.** LLM output is treated as untrusted: a finding is only stored if its excerpt fuzzy-matches the retrieved contract text at ≥ 0.95, and the page number comes from chunk metadata, not the model.
- **Mock-first providers.** Embeddings and reasoning default to deterministic mocks, so the full pipeline runs offline with no API key; switching to OpenAI is two env vars.
- **Page-bounded chunks.** Chunks never span pages, which keeps page attribution exact for highlighting.
- **Two services, one database.** The Express gateway owns auth, workflow, and audit; the FastAPI service is a stateless analysis worker behind an internal API key. Both share one PostgreSQL database (relational + vector).
- **Worst-finding scoring.** Per clause type, only the highest-severity finding counts toward the score, so duplicate flags on one clause cannot inflate it.

## Limitations

- Scanned/image PDFs are rejected with HTTP 422 — only digital PDFs with extractable text are supported.
- Mock mode reasoning is heuristic pattern matching, not a real LLM; finding quality with `mock` providers is for demonstration, not legal use.
- Single shared database between services; no queue — analysis runs synchronously in batches (`ANALYZE_BATCH_SIZE`).
- No CI yet; tests are run manually against a local database.
- Not deployed; runs locally via Docker Compose or the Windows launcher.
- Detection accuracy has not been measured against a labelled contract set.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md) — system design detail
- [SRS.md](SRS.md) — requirements specification
- [postman/](postman/) — API collection

## License

MIT — see [LICENSE](LICENSE).
