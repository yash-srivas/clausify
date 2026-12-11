# Intelligent Legal Contract & Vendor Risk Analyzer

A production-grade, demo-ready B2B LegalTech SaaS platform that analyzes vendor contracts, flags risky clauses against organizational safe templates using Retrieval-Augmented Generation (RAG), and provides continuous-scroll PDF highlighting with interactive risk remediation workflows.

---

## 1. System Architecture

```mermaid
flowchart TD
    subgraph Client ["Frontend Workspace (Vanilla ES6 + Bootstrap 5.3)"]
        UI_A["Associate Dashboard & PDF Review"]
        UI_P["Partner Approvals & Safe Templates"]
        UI_ADM["Admin Analytics & Audit Telemetry"]
        PDF_JS["PDF.js Viewer + Highlight Layer"]
    end

    subgraph BackendGateway ["Backend API Gateway (Node.js 20 / Express)"]
        AUTH["Auth & RBAC Middleware"]
        AUDIT["Immutable Audit Logger"]
        RATE["Rate Limiter & File Validator"]
        WORKFLOW["Contract State Machine"]
        AI_CLIENT["Resilient AI Client (Axios + Tenacity)"]
    end

    subgraph AIService ["AI Microservice (Python 3.11+ / FastAPI)"]
        PARSER["PyPDF2 Parser (<200 char scanned check)"]
        CHUNKER["LangChain Recursive Chunker (Page-bounded)"]
        EMBED["Embedder (Mock 1536d / OpenAI text-embedding-3-small)"]
        RETRIEVAL["pgvector Cosine Retrieval (<=>)"]
        RULES["Deterministic Heuristic Rule Engine"]
        LLM["LLM Reasoner (MockLLM / OpenAI JSON Mode)"]
        VERIFY["Quote Verifier (Fuzzy Ratio >= 0.95)"]
        SCORING["Risk Scoring Engine (0-100 Score & Bands)"]
    end

    subgraph Database ["PostgreSQL 16 with pgvector"]
        PG_REL["Relational Tables (users, contracts, templates, audit_logs)"]
        PG_VEC["Vector Tables (contract_chunks, template_clauses)"]
        HNSW["HNSW Cosine Distance Index"]
    end

    UI_A -->|HTTP / JWT| BackendGateway
    UI_P -->|HTTP / JWT| BackendGateway
    UI_ADM -->|HTTP / JWT| BackendGateway

    BackendGateway -->|SQL Pool| PG_REL
    BackendGateway -->|X-Internal-Key| AIService
    
    AIService -->|Vector Storage & Search| PG_VEC
    PG_VEC --- HNSW
```

---

## 2. Tech Stack

| Layer | Technologies | Key Responsibilities |
|---|---|---|
| **Frontend** | HTML5, CSS3, Bootstrap 5.3, Vanilla JavaScript (ES Modules), PDF.js (v3.11.174), Chart.js | Continuous PDF scroll, text layer quote highlight matching, interactive finding cards, responsive admin dashboards |
| **Backend Gateway** | Node.js 20 LTS, Express 4, `pg` (node-postgres), `jsonwebtoken`, `bcryptjs`, `multer`, `helmet`, `cors`, `express-rate-limit`, `express-validator` | JWT authentication, RBAC authorization, contract lifecycle state machine, audit logging, file streaming |
| **AI Microservice** | Python 3.11+, FastAPI, Uvicorn, Pydantic v2, `psycopg` (v3) with pgvector, `PyPDF2`, `langchain-text-splitters`, `openai`, `tenacity` | PDF extraction, page-bounded chunking, vector embedding, cosine similarity retrieval, quote verification ($\ge 0.95$), risk scoring |
| **Database** | PostgreSQL 16 + pgvector | Hybrid relational & vector store, HNSW indexing on 1536-dim embeddings |
| **Testing** | Jest + Supertest (Backend), Pytest (AI Microservice) | Unit and integration test coverage across all workflow states, mathematical scoring, and quote verification |

---

## 3. Quickstart & Setup

### One-Click Double-Click Launcher (Windows)
Simply double-click **`run.bat`** (or `start.bat`) in the root directory:
- Verifies and starts Docker / PostgreSQL container (`legal_risk_db`)
- Runs database migrations and seeds demo accounts & safe templates
- Launches the AI Microservice (port 8000)
- Launches the Backend API Gateway & Web App (port 3000)
- Automatically opens **`http://localhost:3000`** in your default browser

To stop all services cleanly with one click, double-click **`stop.bat`**.

---

### Prerequisites
- Docker & Docker Compose **OR** Local PostgreSQL 16 with `pgvector`
- Node.js 20 LTS or higher
- Python 3.11 or higher

### Option A: Complete Docker Compose Setup
To launch all services (Database, AI Service, and Backend) via Docker Compose:
```bash
docker compose up -d
```
All services will start up automatically:
- Database: `localhost:5432`
- AI Microservice: `http://localhost:8000`
- Backend & Web UI: `http://localhost:3000`

### Option B: Local Setup (Recommended for Development)

#### 1. Start Database Container
```bash
docker run -d --name legal_risk_db -p 5432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=legal_risk_db pgvector/pgvector:pg16
```

#### 2. Apply Database Schema & Seeds
```bash
cd backend
npm install
npm run db:migrate
npm run seed
```

#### 3. Start AI Microservice
```bash
cd ai-service
pip install -r requirements.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

#### 4. Start Backend & Frontend Gateway
```bash
cd backend
npm start
```
Open your browser to `http://localhost:3000`.

### Phase 1C.1 upgrade for an existing database

Drain analysis work and pause application writes before switching versions. Back up the target database and apply `db/migrations/001_review_integrity.sql` from the repository root with an explicitly selected PostgreSQL connection. `clausify-target` below is the name of your configured libpq service.

```powershell
psql 'service=clausify-target' --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/001_review_integrity.sql
psql 'service=clausify-target' --set=ON_ERROR_STOP=1 --command="SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name IN ('review_revision', 'analysis_ingested_fingerprint') ORDER BY column_name;"
```

Expect `review_revision` to be a non-null `bigint` with default `0`, and `analysis_ingested_fingerprint` to be nullable `text`. Existing reviews start at revision `0`, and the migration is safe to re-run. Fresh Compose databases and the local `npm run db:migrate` setup apply the ordered migration during initialization. Compose does not re-run initialization for a populated volume.

Deploy the backend, AI service and frontend together. Refresh open browser tabs. Submission, finding status, comments, rewrites and Partner decisions use the exact string `review_revision` from the latest findings response. Successful finding writes return the next revision. The internal AI endpoints accept only the contract ID and analysis revision. Both services must resolve the database file path to the same upload storage. Prefer absolute upload directory configuration.

Tenant contracts require an exact organization match. Associates additionally require uploader ownership. Legacy contracts with a null organization are accessible only to their recorded uploader, including in lists, file and finding endpoints, and reports. A caller without an organization cannot access tenant-owned contracts.

New uploads use the active tenant benchmark when available, then an active shared benchmark. Clients can select an eligible active benchmark explicitly. Missing defaults and ambiguous defaults at the same scope return a conflict. A foreign, inactive, or missing explicit template returns not found. Reanalysis can reuse a previously selected archived benchmark if it remains in scope. Shared benchmarks are read-only in the Partner API. Legacy PDFs without a valid stored digest require remediation before AI reanalysis.

### Phase 1D.1 evidence rollout

Drain analysis and pause application writes. Take a verified backup. With `001` applied and the `pgcrypto` extension installed in `public`, use a separate migration-owner connection and apply only `002` to an existing database. The examples use a libpq service named `clausify-owner`. Fresh Compose initialization runs `002` after `001`.

```powershell
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/002_evidence.sql
```

Provision a **dedicated** database login through the owner connection. Use the psql password prompt or your credential manager. The role must have no privileged memberships and must own none of the evidence objects.

```sql
CREATE ROLE clausify_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password clausify_runtime
```

```powershell
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --set=db_name=legal_risk_analyzer --set=runtime_role=clausify_runtime --file=db/evidence_runtime_grants.sql
```

Set the existing `DATABASE_URL` in **both** Node and FastAPI to the restricted login via your normal secret configuration. Keep migrations and seeding on the owner connection. Start the services separately from migration-and-seed launchers. Before enabling writes, connect as the runtime login and verify `current_user`, execute permission on `public.record_contract_evidence(uuid,text,uuid,text,uuid,bigint,bigint,jsonb,jsonb)`, and absence of direct `INSERT`, `UPDATE`, `DELETE`, and `TRUNCATE` permissions on all three evidence tables. Repeat privilege checks after any role membership or default-privilege change. Deploy the Node and FastAPI writers together to avoid unrecorded actions from old instances.

The first recorded action on an existing contract adds a baseline at the prior revision. It creates no historical events. New tracked uploads start with an upload event. Event bytes are UTF-8 JSON sorted by key using PostgreSQL C collation, with array order preserved and numeric values encoded as strings. `event_hash` hashes the stored bytes directly. Event sequence numbers are contiguous. Review revisions can have gaps for untracked transitions, such as starting analysis. The checkpoint outbox holds local pending rows for later delivery. Snapshot rows and approval links are reserved for Phase 1D.2. Evidence links restrict contract hard deletion. Database owners can still rewrite an unanchored chain. Ordinary audit logs continue to follow their existing behavior.

### Phase 1D.2 frozen submissions rollout

After `002` and its runtime grants are in place, pause writes and apply `003` with the migration-owner connection. Grant execution of the two scoped submission functions to the existing restricted runtime role. Deploy the Node backend and frontend together. Fresh Compose initialization runs `003` after `002`.

```powershell
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/003_frozen_submissions.sql
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --set=runtime_role=clausify_runtime --file=db/submission_runtime_grants.sql
```

Existing approvals keep their original records and nullable snapshot links. Inventory pending legacy submissions before rollout. The query below works after `002` and before deploying `003`.

```sql
SELECT c.id, c.organization_id, c.review_revision
FROM public.contracts c
WHERE c.status = 'escalated' AND NOT EXISTS (
    SELECT 1 FROM public.evidence_snapshots s WHERE s.contract_id = c.id
      AND s.pending_review_revision = c.review_revision
);
```

Pending reviews without snapshots stay readable and return `SUBMISSION_SNAPSHOT_REQUIRED` for all Partner decisions, including Request Changes. Handle them through a separately authorized, audited reopening to `in_review` at a new revision, followed by a fresh Associate review and submission. A reopening is a recovery action and creates no approval against the old revision. This rollout performs no automatic reopening or historical snapshot backfill.

New submissions verify the PDF using the existing local upload root, then store the digest, byte length, and safe filename reference with the frozen review. The artifact reference requires the original file to remain available. This phase adds no PDF archive or external witness. Analysis provenance unavailable in the event stream is marked `not_recorded`. Historical template labels and user display names reflect their values at snapshot capture. Existing report exports still represent the current report view. Frozen Partner review content is served through the authenticated findings route.

### Phase 1D.3 checkpoints, verification, and evidence export

For the Windows and Docker deployment sequence, see [Phase 1D controlled rollout](PHASE_1D_ROLLOUT.md).

After applying `001` through `003` and their runtime grants, back up the database and apply only `004` on an existing deployment. Fresh Compose initialization includes it. Provision a distinct non-owner PostgreSQL publisher login with `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT` and no privileged memberships. Set its password through your secret manager or the psql password prompt.

```powershell
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/004_evidence_verification.sql
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --set=db_name=legal_risk_analyzer --set=runtime_role=clausify_runtime --set=checkpoint_role=clausify_checkpoint --file=db/verification_runtime_grants.sql
```

Verify the effective role grants using actual runtime connections before enabling the service. The API should be able to execute `public.read_submission_evidence(uuid,uuid,uuid)` and have no direct evidence-table permissions. The publisher should read the event and outbox tables, read only the contract ID and organization for inventory audits, and update only `delivered_at` and `next_attempt_at` on the outbox. Use TLS for connections across hosts. Keep the database owner out of both runtime configurations.

#### Configure and run the independent witness

| Variable | Process | Required value |
|---|---|---|
| `CHECKPOINT_STORE_DIR` | API, publisher, auditor | Absolute path to an explicitly provisioned witness store |
| `CHECKPOINT_STORE_ID` | API, publisher, auditor | Pinned UUID for that store and signing-key generation |
| `CHECKPOINT_PUBLIC_KEY_FILE` | API, publisher, auditor | Absolute path to a pinned Ed25519 SPKI PEM public key |
| `CHECKPOINT_PRIVATE_KEY_FILE` | Publisher only | Absolute path to the corresponding Ed25519 PKCS#8 PEM private key |
| `CHECKPOINT_DATABASE_URL` | Publisher, auditor | Connection URL for the restricted checkpoint database role |

Run the publisher under a separate OS identity. Use a separately administered witness filesystem, preferably on a different host, which supports hard links, atomic create-if-absent, and durable flushes. Give the publisher write permission, give the API and auditor read-only access, and exclude the PostgreSQL service identity. Keep the private key out of the store, application directory, and API environment. Provision the store and publisher-generated stream directories with `0750` or stricter on POSIX, the private key with `0600`, and protect the public-key configuration from writes by service identities. On Windows, verify the effective NTFS ACLs on the directory and its parents, mount, and key files using `icacls` or `Get-Acl`. POSIX mode enforcement and directory fsync are unavailable on Windows; verify the storage service's crash-durability guarantees before relying on that deployment.

Create the Ed25519 key pair with your managed key provisioning process. As an example, OpenSSL can generate a new PEM private key with `openssl genpkey -algorithm ED25519 -out <private-key.pem>` and derive the public key with `openssl pkey -in <private-key.pem> -pubout -out <public-key.pem>`. Create the destination in a protected directory before generation. Pin the store UUID and public key through a trusted channel separate from the database and archive. Keep an encrypted recovery copy of the private key with restricted access.

```powershell
node backend/scripts/checkpoints.js init
node backend/scripts/checkpoints.js publish
node backend/scripts/checkpoints.js audit
```

Run `init` once on a new, empty checkpoint store as the publisher. It writes a signed store marker. Run `publish` from an external scheduler and alert on nonzero exits and aged pending outbox rows. Each invocation drains up to 1,000 events. Publishers claim the earliest undelivered item per contract using `SKIP LOCKED`; storage failures defer that item for 30 seconds. Durable create-once receipt files live at `<store>/<contract UUID>/<four-digit sequence>.json`. The publisher acknowledges the database row only after verifying the durable receipt. A lost acknowledgement is recovered by replaying and comparing the same receipt. The API has no alternate witness store.

Run `audit` on a schedule with read-only store access and retain its output separately. It starts from the independent receipt inventory and checks the corresponding database contracts and witnessed events. This detects a witnessed stream disappearing from PostgreSQL even if the API can no longer find the contract. Store the signed marker, inventory, and receipts in separately administered versioned or retention-locked backups. Monitor the inventory for disappearing streams or decreasing witness sequences; an attacker controlling the witness filesystem can otherwise remove its own records. A local directory separates trust from a database-only attacker when permissions are correctly enforced. A privileged administrator on the shared host can control both stores.

If the witness is unavailable, restore the original store identity, the signed marker, the receipts, and the pinned key from verified backups. Run inventory audit before restarting publication. If PostgreSQL was restored to an earlier point, reconcile it with the independently retained receipts and recover missing committed events from the database backup or WAL before accepting new evidence. Preserve all receipts on conflicts. After suspected key compromise, quarantine the old store, retain its evidence and independently timestamped backups, and arrange a reviewed transition to a new key and store. This format pins one key per store; it does not automate rotation or accept multiple key generations. Older pinned keys and receipts remain necessary for old bundles.

#### API and offline verification

Use an Authorization bearer header for both routes. Supply the frozen snapshot UUID, available as `submission_snapshot.id` from the authorized findings response during Partner review. Preserve the UUID with historical exports.

- `GET /api/contracts/:id/evidence/:snapshotId/verify` checks the frozen snapshot, selected decision, complete captured event chain, original PDF, and latest independent witness. `VERIFIED_THROUGH_CHECKPOINT` means the witness covers the checked chain head. `PENDING_CHECKPOINT` means the store responded and the chain has an unwitnessed tail or no receipt. `MISMATCH` (409) means integrity verification failed. `UNAVAILABLE` (503) means the service could not complete verification. Unauthorized or unknown references return access errors.
- `GET /api/contracts/:id/evidence/:snapshotId/export` streams the verified original PDF and a deterministic uncompressed ustar archive after the same checks. A locally consistent pending bundle carries its pending result and the available receipt, if any. The archive is confidential contract material, including review comments and the linked Partner note. Restrict distribution and use TLS. Existing live reports continue to use their own routes.

The archive member order is `manifest.json`, `snapshot.json`, `events.jsonl`, `decision.json`, `checkpoint.json`, `verification.json`, `original.pdf`. All paths, types, and tar headers are fixed. The manifest lists the format and scope, snapshot digest and revisions, and byte length and SHA-256 for every other member. The snapshot uses its exact PostgreSQL canonical bytes. Each event uses its exact bytes followed by one LF. Decision and receipt files contain canonical JSON or `null`; the decision's authenticated record time is in its event. The bundle includes the contract chain at export time, including events after the chosen submission, and only the selected snapshot and its linked decision detail. The PDF is hashed and copied into a private temporary file before output and is streamed with bounded memory. The verification limits are 8,192 events, 256 KiB per event, 4 MiB for a snapshot, 8 MiB of combined raw database evidence, and a 100 MiB PDF. Oversized evidence requires operator attention.

Copy the receipt for the archive's captured head from the independent store and obtain the pinned key and store UUID out of band. Inspect the store inventory to determine whether the bundle reflects the checkpoint you intend to verify. The CLI reads and validates the tar structure without extracting it or querying PostgreSQL.

```powershell
node backend/scripts/verify-evidence.js evidence.tar trusted-public.pem trusted-receipt.json <trusted-store-uuid>
```

Exit code `0` confirms the bundle through that trusted checkpoint. Exit code `2` indicates a valid prefix with an unwitnessed tail relative to the supplied receipt. Exit code `1` indicates mismatch, invalid input, or unavailable input. A newer trusted receipt than the exported chain produces a truncation mismatch; use the receipt for the specific archived head to verify that historical bundle. Receipts date when the witness observed a hash using the publisher clock. Maintain original PDF backups separately since the witness stores digests and receipts only. Individual Associate proof is verified separately for signed reviews.

### Signed Associate review and final report

Use the controlled rollout runbook for the live database. For a deployment with `001` present and Phase 1D absent, apply `002` through `006` in order and apply their matching restricted grants. For a deployment already through `004`, apply the following files using the migration owner:

```powershell
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/005_associate_signing.sql
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --set=runtime_role=clausify_runtime --file=db/signing_runtime_grants.sql
psql 'service=clausify-owner' -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/006_manual_clause_edits.sql
```

Deploy the new Node and frontend together after the migrations. The database rejects new unsigned escalations and decisions. Previously finalized decisions and legacy evidence bundles remain historical records. An older pending review requires an authorized, audited reopening and a fresh signed submission. Keep an active Partner in the Associate's organization. An unassigned legacy Associate contract remains owner-scoped and cannot use this organization signing workflow.

Run `npm ci` in `backend` to install Nodemailer with the other dependencies. Set `SIGNING_OTP_PEPPER` to a secret from at least 32 cryptographically random bytes. Set `SMTP_HOST`, `SMTP_PORT` (587 with mandatory STARTTLS or 465 with TLS), `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` via the secret store. Use a legitimate relay and registered destination accounts. The HTTP request issues an OTP to the registered inbox, and the server stores only its keyed digest. Each code expires after ten minutes and allows at most five submitted attempts. Issuance is rate limited per account and purpose.

For a separately deployed worker, apply migration `010_review_mail_claims.sql` and then `db/review_mail_runtime_grants.sql` with `-v runtime_role=clausify_runtime` before starting the updated code. Stop old workers during this change. Schedule `node backend/scripts/review-mail.js` under the restricted runtime login and SMTP environment, and keep the checkpoint publisher and audit jobs scheduled. A definitive temporary rejection is retried with backoff up to ten attempts. Permanent errors and uncertain or interrupted claims are held for operator review. Reconcile ambiguous claims against relay records and the recipient before authorizing any resend. A stable message ID aids reconciliation. An SMTP acceptance records the relay's acknowledgement. Confirm inbox delivery separately.

#### Gmail in the isolated guide demo

The demo defaults to the mock inbox at [http://127.0.0.1:3101/](http://127.0.0.1:3101/). SMTP mode starts only after Gmail authentication succeeds and the two designated QA accounts exist. It connects to `smtp.gmail.com:587` with mandatory STARTTLS. The mock inbox is closed in SMTP mode. The demo only sends external mail to the two configured QA addresses, and OTPs go to the enrolled Associate's registered QA address.

1. Use a Gmail sender with Google 2-Step Verification and create an App Password for Clausify. Use a separate demo sender if available. Accounts whose security policy disables App Passwords need an eligible account. See [Google's App Password instructions](https://support.google.com/accounts/answer/2461835).
2. Copy `scripts/guide-demo-gmail.env.example` to a private path outside the repository, such as `%LOCALAPPDATA%\Clausify\gmail.env`. Limit access to your Windows account and trusted system administrators. Fill `CLAUSIFY_DEMO_MAIL_MODE=smtp`, `SMTP_USER`, `SMTP_PASSWORD`, `CLAUSIFY_QA_ASSOCIATE_EMAIL`, and `CLAUSIFY_QA_PARTNER_EMAIL`. Use distinct inboxes controlled by the QA participants. `SMTP_HOST` and `SMTP_PORT` can be omitted or set to `smtp.gmail.com` and `587`. `SMTP_FROM` defaults to the sender's Gmail address. Set `CLAUSIFY_QA_ASSOCIATE_PASSWORD` and `CLAUSIFY_QA_PARTNER_PASSWORD` to separate application login passwords of 12–72 UTF-8 bytes for initial provisioning.
3. From the repository root, with Docker and the isolated guide demo database running, use PowerShell:

   ```powershell
   $mailConfig = Join-Path $env:LOCALAPPDATA 'Clausify\gmail.env'
   node --env-file="$mailConfig" scripts/guide-demo-mail.cjs check
   node --env-file="$mailConfig" scripts/guide-demo-mail.cjs test-email
   node --env-file="$mailConfig" scripts/guide-demo-mail.cjs provision
   ```

   Stop if a command fails. The controlled self-test sends to the configured Gmail account. Confirm that it arrives. Provision once for the chosen test identities. Existing emails cause the entire provision operation to stop without changing accounts. Remove the two application password entries from the file once the accounts are provisioned and the passwords are stored securely.
4. Stop the current demo supervisor with Ctrl+C if it is in the foreground. For a background demo, run the helper below. Leave the demo Docker container running. Restart from the repository root.

   ```powershell
   & ([scriptblock]::Create((Get-Content -Raw -LiteralPath scripts/stop-guide-demo.ps1)))
   node --env-file="$mailConfig" scripts/guide-demo.cjs resume --fresh-logins
   ```

   Run the helper only for a background launch. To return to mock mode, stop the supervised demo the same way, set `$env:CLAUSIFY_DEMO_MAIL_MODE = 'mock'`, and restart with `node scripts/guide-demo.cjs resume --fresh-logins` without the private environment file. Clear the shell mode override before a future SMTP launch since an exported variable takes precedence over Node's environment file.
5. Open [the guide demo login](http://127.0.0.1:3100/login.html). Sign in with the new QA Associate account and use a fresh synthetic review. Check the registered inbox for both key-enrollment and submission OTPs. Use a separate browser profile for the QA Partner account. Verify the submitted review, decide it and download the Final Review Dossier. Confirm that the Partner receives the submission notice and the Associate receives the decision notice. Repeat on synthetic matters to check Request Changes and Rejection. Run `node scripts/guide-demo-mail.cjs status` for redacted queue counts.

In a secure browser context (HTTPS or local loopback), open the reviewed contract, choose **Sign and submit to Partner**, and select the intended Partner. First use on that account enrolls a nonextractable browser P-256 private key with proof of possession and a fresh email OTP. A separate OTP and consent step authorize the exact submission. The signed manifest covers the Associate and organization, recipient, original PDF digest, snapshot digest, review revisions, credential fingerprint, and one-use challenge. The server recomputes the snapshot immediately before commit and aborts if the review changed. Signature proof, snapshot, submission event and notification enqueue share the same transaction. The private key stays in that browser profile. An authorized operator can retire an active credential by setting its `revoked_at` under the owner credential after independently confirming the recovery request and recording it in the organization's incident log. Keep prior credential and proof rows. The Associate then enrolls a new key using the registered email. A revoked key blocks pending decisions and remains identifiable for historical verification.

The Partner verifies the assigned frozen review in the queue. The decision API recomputes signature, PDF, snapshot, and event integrity and requires the independent checkpoint before it writes a decision. Request Changes retains all prior snapshots and signatures. A final approval or rejection creates one downloadable report. Wait for its decision checkpoint, then use the review workspace or `GET /api/contracts/:id/evidence/:snapshotId/report` with a bearer header. The endpoint returns the stored bytes only after checking their SHA-256 against the witnessed decision. The frozen workspace's original-PDF route also uses the snapshot's digest. Legacy executive reports keep their existing live-data behavior. Signed v2 evidence bundles add `associate-signature.json` before `original.pdf`. The existing offline verifier identifies the verified Associate and reports the final report SHA-256, which can be checked against the downloaded PDF.

For mixed-script reports, configure `FINAL_REPORT_FONT_FILE` and optionally `FINAL_REPORT_BOLD_FONT_FILE` as absolute, administrator-controlled font paths covering the required glyphs. The default Helvetica fonts cover Western text. The downloaded report remains the original generated artifact after font or application changes.

In the Associate Risk Findings panel, **Edit Clause** beside **Clean Replacement Clause** saves a separate Associate-edited replacement. **Regenerate AI** updates the AI suggestion while retaining the manual replacement and the original suggestion available when regeneration first runs under migration `006`. The complete replacement and its edit attribution are frozen with the next signed review and included in the evidence bundle and final report. Reanalysis is blocked while the draft contains manual replacements because it replaces the findings. Existing snapshots and PDFs remain as originally stored.

New final decisions issue dossier v2.0. The PDF is rendered from the verified frozen submission and witnessed history, including earlier Partner feedback whose digest matches its decision event. The report, final decision, and decision event commit together. A rendering failure rolls back the transaction so it can be retried. The verification endpoint and detached evidence chain carry the report version and SHA-256. Earlier PDFs remain the originally issued artifacts and are labeled historical. The original PDF and evidence bundle are separate downloads. For approval, policy `high-or-source-review.v1` requires a Partner to explicitly acknowledge every HIGH finding and every finding requiring source review, and to record a written rationale. This rule applies even when the Associate previously accepted or dismissed the finding. The acknowledgment is an internal workflow decision, and the report does not establish adoption of any proposed wording.

Future analysis records the actual provider and model in its publication evidence. The bundled demo uses deterministic mock screening and is labeled accordingly. Operative excerpts are matched against extracted source text, normalized for typography and whitespace during lookup. Rule explanations carry their own source passages. Unsupported claims require human source review. Benchmark language represents internal policy and still requires legal interpretation. Configure administrator-controlled regular and bold TrueType font files covering the document languages. The Windows demo embeds locally installed Arial. Historical evidence remains unchanged.

The operative-clause analyzer requires migration `007_source_grounded_analysis.sql` and, for a restricted deployment role, `grounding_runtime_grants.sql` with `runtime_role` set to the application database role. It checks the immutable PDF hash again before scanning the page text. Confirmed rule findings have an exact extracted quotation, page, and a clause number where one was extracted. Model observations and benchmark applicability or jurisdiction warnings remain unscored. The screening score takes the highest risk in each category (45 HIGH, 6 MEDIUM, 2 LOW; capped at 100). With no supported findings the review is unscored. This score is a prioritization aid. It does not assess enforceability, and scanned PDFs and clause patterns requiring multiple pages remain limited.

Apply `008_clause_review_coverage.sql` before running the analyzer with satisfactory checks and optional observations. The workspace distinguishes **No scored risks**, when there are source-backed safeguards but no supported risk to score, from insufficient coverage. Satisfactory checks cover named safeguards only. Missing benchmark items and optional items such as service credits are shown separately and do not affect the score. Past analysis and signed artifacts retain their recorded values.

The structured India demo playbooks are defined in `db/playbooks.json`. Apply `009_structured_playbooks.sql` before running code that reads them. In the existing isolated guide demo, `node scripts/playbook-seed.cjs` applies 009 and inserts or verifies the four built-in v1 catalogs. The seed targets only the named loopback demo database, preserves earlier versions, and rejects drift in an existing seed. The analyzer retrieves all comparison items by the selected template ID and version, compares operative excerpts with documented policy conditions, and uses the selected policy item to offer a classified proposal or negotiation guidance when the source, agreement profile, and governing law support it. Numbered continuation pages keep separate source anchors. Benchmark embeddings are unused for this deterministic comparison and remain unset. The catalogs are internal demonstration policy and do not establish legal obligations or compliance.

Future structured analyses classify the proposed response as a contractual proposal, a draft with bracketed values to agree, negotiation guidance, or no supported proposal. Associate-edited wording remains a separate frozen proposal. The visual redline compares the exact source and proposed text and shows insertions and deletions; very large comparisons fall back to separately displayed wording. The raw score adds the strongest confirmed contribution in each category (HIGH 45, MEDIUM 6, LOW 2). There is no confidence multiplier or normalization. The display caps the sum at 100 and exposes the raw total and contributions. The bands are LOW through 33, MEDIUM through 66, and HIGH from 67. An analysis without confirmed findings has no numerical score.

Newly issued Final Review Dossiers use v2.1. The cover distinguishes approval and rejection and states remaining material exposure. Safeguards are summarized with source references and retained in full in the signed review. Extracted contract profile fields are candidates with page references. Earlier dossier bytes and digests remain stored as issued.

Database-backed tests require the separate `CLAUSIFY_TEST_DATABASE_URL` setting and an isolated database whose name ends in `_test`. Standard Jest test runs do not load `backend/.env`. Run the focused mocked suites when a disposable test database has not been provisioned. Pytest skips the database integration files without this setting. Never run the legacy fixture setup and cleanup against a live or preserved demo database.

The local signing assurance combines control of the organization's registered inbox and browser key. It does not establish a government-verified legal identity, provide hardware-backed key isolation, or resist compromise of the browser origin, email account, and server trust boundary. The witnessed evidence detects rewriting of already checkpointed records if the witness and its independent inventory remain protected. Keep the upload bytes, immutable reports, database, and witness inventory in the backup plan. Browser key loss requires the controlled recovery above. Decisions affected by a revoked pending key need audited reopening and a new signature.

#### Indian CCA eSign integration boundary

Local proof verification is implemented as its own versioned proof handler. A future certified provider adapter must use a separate proof version and leave the local signing result and checkpoint receipt distinct. The adapter starts only after recording the signer's explicit consent on the exact document digest, selected recipient, and frozen review scope. Persist a nonce, provider transaction ID, and expiry. The callback must authenticate against the onboarded provider configuration and independently validate the returned signature, certificate chain, status and signer identity, plus transaction ID, nonce, expiry, and the originally authorized digest before passing an immutable proof to the existing atomic submission transaction. A deployment accepting certified proofs also needs offline validation rules and retained certificate and revocation evidence. No certified-provider adapter or credentials are configured. Obtain current onboarding and API documentation directly from the selected provider. [CCA eSign service](https://cca.gov.in/eSign.html) · [CCA API specifications](https://cca.gov.in/eSignAPI.html)

---

## 4. Environment Variables Reference

### Backend (`backend/.env`)
| Variable | Default Value | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port for backend and frontend static assets |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/legal_risk_db` | PostgreSQL connection string |
| `JWT_SECRET` | `super-secret-jwt-key-...` | Secret used to sign authentication tokens |
| `JWT_EXPIRES_IN` | `8h` | Token expiration time |
| `AI_SERVICE_URL` | `http://localhost:8000` | Internal URL for the AI FastAPI microservice |
| `INTERNAL_API_KEY` | `dev-internal-secret-key-32chars-min!` | Shared secret header `X-Internal-Key` |
| `UPLOAD_DIR` | `uploads/` | Directory storing uploaded contract PDFs |
| `CORS_ORIGIN` | `*` | Allowed CORS origins |

### AI Microservice (`ai-service/.env`)
| Variable | Default Value | Description |
|---|---|---|
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/legal_risk_db` | PostgreSQL connection string |
| `INTERNAL_API_KEY` | `dev-internal-secret-key-32chars-min!` | Secret required on `X-Internal-Key` header |
| `EMBEDDING_PROVIDER` | `mock` | `mock` (deterministic unit vectors) or `openai` |
| `LLM_PROVIDER` | `mock` | `mock` (deterministic pattern reasoner) or `openai` |
| `OPENAI_API_KEY` | `sk-...` | Optional API key when provider is set to `openai` |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | OpenAI model name |
| `LLM_MODEL` | `gpt-4o-mini` | OpenAI LLM model name |
| `EMBEDDING_DIM` | `1536` | Vector dimensionality (must match schema) |

---

## 5. Seeded Demo Accounts

| Role | Email | Password | Pre-configured Responsibilities |
|---|---|---|---|
| **Legal Associate** | `associate@demo.com` | `Demo@123` | Uploads vendor PDFs, reviews findings, inspects quotes in PDF, accepts/dismisses findings, escalates to Partner |
| **Legal Partner** | `partner@demo.com` | `Demo@123` | Reviews escalated contracts, executes Approve/Reject/Request Changes decisions, manages Safe Legal Templates |
| **System Admin** | `admin@demo.com` | `Demo@123` | Manages users (CRUD + toggle status), inspects immutable audit logs, monitors AI token usage and health telemetry |

---

## 6. End-to-End 5-Step Demo Walkthrough

### Step 1: Upload a Risky Contract (Associate)
1. Navigate to `http://localhost:3000` and click the **Legal Associate** quick-login button (`associate@demo.com`).
2. On the **Contracts Dashboard**, select **Standard Safe Vendor Template v1** and drag & drop `samples/contract_risky_1.pdf`.
3. Click **Upload & Run AI Risk Analysis**.
4. The contract appears in the table with status `UPLOADED` $\rightarrow$ `PROCESSING`. The dashboard polls every 3 seconds and seamlessly updates to `IN REVIEW` with an overall risk score (e.g. `78/100 HIGH`).

### Step 2: Interactive PDF Review & Quote Highlighting
1. Click **Review** on the contract row to open the Split-Screen Workspace (`associate/review.html`).
2. On the right, notice the **Findings Panel** showing:
   - Overall Risk Score dial: `78 / 100` (High Risk band)
   - Risk Filter Chips (`High`, `Medium`, `Low`)
   - High-severity cards (e.g. Unlimited Liability, Auto-Renewal, Unilateral Termination).
3. Click any finding card: the left PDF viewer instantly scrolls to the exact page, highlights the text excerpt in red/amber, and applies a pulsing animation.
4. Click on a highlighted excerpt in the PDF: the right panel instantly focuses the corresponding finding card.
5. In the finding card:
   - Click **Copy** to copy the safer suggested rewrite.
   - Select tone **Firm** and click **Regenerate** to re-prompt the rewrite engine.
   - Click **Accept** or add a comment thread note.
6. Click **Submit for Partner Approval** at the bottom right. The contract status transitions to `ESCALATED`.

### Step 3: Partner Approval Workflow (Partner)
1. Logout and log in as **Legal Partner** (`partner@demo.com`).
2. Navigate to **Approvals** (`partner/approvals.html`).
3. Under the **Pending Escalations** tab, locate the submitted contract and click **Review & Decide**.
4. Review the findings overview, enter a partner note (e.g. *"Approved subject to addendum liability cap"*), and click **Approve**.
5. The contract status transitions to `APPROVED`.

### Step 4: Safe Template Versioning & Re-embedding (Partner)
1. In the navigation bar, click **Safe Templates** (`partner/templates.html`).
2. Select **Standard Safe Vendor Template v1**.
3. Expand **Limitation of Liability** and modify the safe benchmark text.
4. Click **Save & Re-embed**.
5. The template version increments to `v2`, a historical snapshot is recorded in `template_versions`, and background re-embedding updates all pgvector embeddings.
6. Click **Version History** to inspect the audit snapshot trail.

### Step 5: Executive Analytics & Audit Logs (Admin)
1. Logout and log in as **System Admin** (`admin@demo.com`).
2. Navigate to **Analytics** (`admin/analytics.html`): inspect the KPI summary cards, the Ingestion Timeline chart, Risk Distribution donut, and API Token breakdown.
3. Navigate to **Users** (`admin/users.html`): toggle a user's active status or test password reset.
4. Navigate to **Audit Logs** (`admin/audit.html`): inspect the immutable log of every upload, status update, and approval with IP and metadata inspection.

---

## 7. Risk Scoring Model

The overall contract risk score is normalized to a **0–100 scale** using weighted clause severity points:

$$\text{Total Points} = \sum_{f \in \text{Findings}} \text{Weight}(f.\text{risk\_level}) \times \text{ClauseMultiplier}$$

- **Point Weights**:
  - `LOW` Risk = 1 pt
  - `MEDIUM` Risk = 3 pts
  - `HIGH` Risk = 5 pts
- **Risk Bands**:
  - **LOW RISK**: 0 – 33
  - **MEDIUM RISK**: 34 – 66
  - **HIGH RISK**: 67 – 100

### Strict Quote Verification
To eliminate LLM hallucinations:
1. Every quote proposed by an LLM is extracted and matched against the source chunks retrieved for that contract.
2. The fuzzy similarity ratio between the quote and retrieved text is evaluated using Levenshtein distance and character bigrams.
3. If the similarity ratio is **$\ge 0.95$**, the quote is marked `verified = True` and the exact page number is derived directly from the chunk metadata.
4. If the ratio is **$< 0.95$**, the finding is discarded as a hallucination, ensuring zero ungrounded flags.

---

## 8. Test Execution

### Run All Backend Unit & Integration Tests (Jest)
```bash
cd backend
npm test
```
*Executes 29 tests covering Authentication, RBAC Matrix, Mutating Audit Loggers, Contract Workflow State Machine, and PDF Text Layer Quote Matching.*

### Run All AI Microservice Tests (Pytest)
```bash
cd ai-service
pytest
```
*Executes 24 tests covering Page-bounded LangChain Chunking, Mock 1536-dim Unit Embedder, Scanned PDF 422 Detection, Heuristic Rule Engine, Strict Quote Verifier, Scoring Algorithm, and End-to-End Analysis.*

### Root Test Command
From the project root:
```bash
npm run test:backend
npm run test:ai
```

---

## 9. Assumptions & Known Limitations

1. **Scanned PDF Documents**: OCR (Optical Character Recognition) is computationally heavy and intentionally out-of-scope for the real-time MVP. Uploaded PDFs with $<200$ extractable characters immediately trigger HTTP 422 with code `NO_EXTRACTABLE_TEXT`.
2. **Text-Layer Quote Highlighting**: PDF highlighting operates on the PDF.js HTML textLayer DOM elements rather than destructive PDF canvas modifications. This guarantees instantaneous browser rendering without altering the underlying file.
3. **Stateless AI Service**: The FastAPI microservice operates as a stateless computational worker. It reads from and writes to the shared PostgreSQL vector database using internal authentication.
4. **Mock Provider Parity**: The system functions identically in both `MOCK` and `OPENAI` modes. Mock mode generates deterministic 1536-dimensional unit vectors and applies deterministic heuristic reasoning, guaranteeing complete demo functionality without external network dependencies.

---

## 10. Security, Digital Signatures & QR Verification

Clausify implements defense-in-depth across **Authentication**, **Integrity**, **Non-Repudiation**, and **Access Confidentiality**:

- **Authentication & RBAC:** `bcrypt` password hashing + 8-hour HS256 JWT verified against `users.is_active` on every API request, plus `X-Internal-Key` protection for the FastAPI AI service.
- **Strict Partner-Only PDF Access:** Once an Associate signs and submits a contract to a specific Partner, only the uploading Associate and that assigned Partner can stream the PDF (`/api/contracts/:id/file`, `/evidence/:snapshotId/pdf`), view findings, or export dossiers (`403 FORBIDDEN` for other users).
- **AES-256-GCM Encryption at Rest:** When `FILE_ENCRYPTION_KEY` (64-char hex) is configured, uploaded PDFs are encrypted on disk with AES-256-GCM (`CLFENC1` envelope) and decrypted/authenticated on read by both the Node backend and Python AI service alongside plaintext SHA-256 verification.
- **Mutual ECDSA P-256 Digital Signatures (Non-Repudiation):**
  - Both **Associates** (on submission) and **Partners** (on `approve` / `reject` / `request-changes`) enroll non-extractable **ECDSA P-256** browser keys via WebCrypto + 8-digit email OTP (showing a masked email hint in the UI).
  - Submissions and Partner decisions are bound to canonical JSON snapshots, hash-chained `evidence_events`, and Ed25519 witness checkpoints.
- **QR Code Document Verification (`/verify.html`):**
  - Every Final Review Dossier PDF embeds a scannable QR code on the cover page (also visible in the Partner Approvals modal).
  - Scanning opens `/verify.html?snapshot=<id>&hash=<sha256>` backed by `GET /api/verify/:snapshotId`, displaying `VERIFIED & AUTHENTIC`, SHA-256 fingerprints, Associate & Partner signature metadata, and Ed25519 checkpoint status **without exposing confidential contract clauses or PDF bytes**.

---

## 11. Environment & Secrets Setup (Docker Compose)

1. Copy `.env.example` to `.env` in the repository root (`.env` is gitignored):
   ```bash
   cp .env.example .env
   ```
2. Generate unique 64-character hex keys for `SIGNING_OTP_PEPPER` and `FILE_ENCRYPTION_KEY`, and a UUID for `CHECKPOINT_STORE_ID`.
3. *(Optional)* Add Gmail SMTP credentials (`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER`, `SMTP_PASSWORD` App Password, `SMTP_FROM`) in `.env` for real email OTP delivery. When `SMTP_HOST` is omitted in dev, OTP codes are logged to `docker logs -f legal_risk_backend`.
4. Launch all services:
   ```bash
   docker compose up -d --build
   ```
5. Open **`http://127.0.0.1:3000`** (or `http://localhost:3000`).

---

## 12. Agentic AI Workflow & Guardrails

Clausify includes an autonomous **Plan -> Execute -> Verify -> Self-Correct -> HITL Checkpoint** agentic orchestrator (`ContractReviewAgent` in `ai-service/app/services/agent_orchestrator.py`), exposed via `POST /agent/review` and `POST /api/contracts/:id/agent-review`:

- **Allow-Listed Tool Calling**: `sanitize_document`, `plan_clause_audit`, `run_heuristic_rules`, `verify_verbatim_quote` (with bounded self-correction alignment), `generate_posture_redline`, and `compute_risk_score`.
- **Safety Guardrails**: Indirect prompt-injection sanitization, `MAX_AGENT_STEPS = 24` loop budget, `>= 0.95` verbatim quote verification, and mandatory **Human-in-the-Loop (HITL)** enforcement (`requires_human_approval: true` — the agent never approves or signs contracts).
- **Full Documentation**: See [`AGENTIC_ARCHITECTURE.md`](AGENTIC_ARCHITECTURE.md) for the architecture diagram, tool catalog, guardrail specifications, and performance benchmarks.


