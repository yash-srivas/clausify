# Clausify Phase 1D controlled rollout

This runbook applies to the existing Windows installation with PostgreSQL in Docker. Run production commands only during an authorized maintenance window. Keep the restored rehearsal database and rehearsal credentials separate from production.

## 1. Pre-cutover security checks

- Inspect backup ACLs from a normal owner session outside managed workspace tooling. The backup root has parent inheritance disabled. The November 21 audit found a renewed `YASH1407\CodexSandboxUsers` read grant on the root that inherited to every child. Remove that grant in the normal owner session if it is present, then run `icacls <backup-root> /T /C` and check the output. Confirm that only the owner, SYSTEM, and Administrators have access. Under a genuinely separate non-admin account outside managed tooling, attempt to open the dump and one backed-up PDF with `[IO.File]::OpenRead(<path>)`. Expect `UnauthorizedAccessException`. A managed sandbox probe previously added a read grant, so independent denial remains unproven. Protect the upload and service-secret paths as well. Their current ACLs include broad readers. Inventory other backup copies and review possible exposure before using fresh credentials.
- This procedure assumes **host-local** Node, FastAPI, PostgreSQL clients, and browser. The audit found Docker publishing PostgreSQL on all IPv4 and IPv6 interfaces, PostgreSQL TLS disabled, and no listeners on ports 3000 or 8000 at the time sampled. Windows Firewall has an effective inbound default of Block, but Public-profile application allow rules exist for Node, Python, and Docker. Do not infer off-host denial from the firewall default. Retain the loopback binds below, and use authenticated TLS and a separately approved network policy for any cross-host traffic. The unrelated database on port 5432 is outside this change.
- Reserve two unique production passwords in an approved vault for the role provisioning below. Node and FastAPI can use the rehearsed shared `clausify_runtime` profile. Keep the publisher on `clausify_checkpoint` and the database owner on the administrator path. The application role has broad working-table access and can assert actor IDs to evidence functions. Treat both applications as one database credential trust boundary. If policy requires compromise isolation between Node and FastAPI, stop and rehearse distinct, tailored grants before cutover.
- Prepare a witness on a separately administered filesystem. Use a dedicated publisher Windows identity, a read-only API and auditor ACL, and exclude the database identity. Use absolute paths as resolved under the service identities. A mapped drive from an interactive session may be invisible to a service. Verify the target supports hard links and durable publication, and that it is reachable after restart. Store off-host, versioned or retention-locked copies of the signed marker and stream inventory. The CLI uses a filesystem store and does not copy receipts to remote retention automatically. It also does not call directory fsync on Windows.
- After key provisioning is authorized, create the Ed25519 private key with `openssl genpkey -algorithm ED25519 -out <protected-private.pem>` in a pre-restricted directory. Derive its SPKI PEM with `openssl pkey -in <protected-private.pem> -pubout -out <protected-public.pem>`. Use a fresh store UUID from `[guid]::NewGuid().ToString()`. Pin the public key and UUID independently of the witness. Keep an encrypted recovery copy of the private key. The publisher loads an unencrypted PKCS#8 PEM at runtime, so its file and parent ACLs are security controls. Keep it out of the API environment and behind a separate Windows identity.

Use `icacls <directory>` on each target and its parents. For **new empty directories only**, apply explicit inheritable grants to the owner and designated recovery principals, then disable parent inheritance:

| Path | Publisher | API | Auditor |
|---|---|---|---|
| Witness root | Modify | Read & execute | Read & execute |
| Private-key directory | Read & execute | No grant | No grant |
| Pinned public-key location | Read & execute | Read & execute | Read & execute |

For example, use `icacls $witness /grant:r "${publisher}:(OI)(CI)M" "${api}:(OI)(CI)RX" "${auditor}:(OI)(CI)RX"` after establishing the owner, SYSTEM, and administrative recovery grants. Use `icacls $witness /inheritance:r` to remove inherited access on an empty witness root. Apply the corresponding matrix to the key directories. Test actual read and write under the designated identities. Protect the pinned key location from change by the publisher as well as the API.

From a normal owner PowerShell, the targeted command for the observed backup ACL drift is `icacls 'C:\Users\yashw\ClausifySecureBackups' /remove:g 'YASH1407\CodexSandboxUsers'`. Verify the descendants immediately. If managed tooling can restore access to this path, move the next verified backup to a storage boundary that it does not manage. Leave the existing backup intact throughout that transition.

## 2. Quiesce, back up, and preflight

Pause writes and drain analysis jobs. Record counts and the status distribution for contracts, findings, users, and approvals. Verify migrations through `001`, `public.digest(bytea,text)` from the `pgcrypto` extension, and the `vector` extension. Check for escalated reviews without snapshots. Arrange a separately authorized reopening at a new review revision for any such contract so the Associate can resubmit. Avoid backfilling or fabricating historical evidence.

Create a fresh custom-format database dump and a corresponding copy of the upload root while writes are paused. Keep the dump binary end to end. On Windows, use `pg_dump -Fc -f` inside Docker and `docker cp` instead of redirecting binary stdout through PowerShell. Hash the copied dump, restore into a network-isolated PostgreSQL 16/pgvector database with `pg_restore --exit-on-error`, compare row counts and content, and verify each backed-up PDF against the restored `contracts.file_hash`. Stop on any mismatch, missing artifact, or unexpected migration state.

```powershell
$backupRoot = Read-Host 'Approved, ACL-restricted backup destination'
$dump = "clausify-pre-1d-$(Get-Date -Format yyyyMMdd-HHmmss).dump"
docker exec --user postgres legal_risk_db sh -ec 'umask 077; exec pg_dump -U postgres -d legal_risk_analyzer -Fc -f "$1"' sh "/tmp/$dump"
if ($LASTEXITCODE) { throw 'Backup failed' }
docker cp "legal_risk_db:/tmp/$dump" (Join-Path $backupRoot $dump)
if ($LASTEXITCODE) { throw 'Backup copy failed' }
Get-FileHash -LiteralPath (Join-Path $backupRoot $dump) -Algorithm SHA256
robocopy (Resolve-Path backend/uploads).Path (Join-Path $backupRoot 'uploads') /E /COPY:DAT /R:1 /W:1
if ($LASTEXITCODE -ge 8) { throw 'PDF backup failed' }
```

## 3. Restrict Docker and PostgreSQL authentication

The existing container belongs to Compose project `clausify`, service `db`, and stores its data in `clausify_pgdata`. Before recreating it, verify that mount, that `PG_VERSION` exists in it, and that the local image tag still resolves to the current container's image ID. The following override explicitly references the existing volume. Keep the override for future Compose operations. Review its parsed binding before applying it. Only the database container is recreated.

```powershell
$overridePath = Read-Host 'Absolute path for the approved Compose override file'
@'
services:
  db:
    ports: !override
      - "127.0.0.1:5433:5432"
volumes:
  pgdata: !override
    external: true
    name: clausify_pgdata
'@ | Set-Content -LiteralPath $overridePath -Encoding ascii
$compose = @('-p','clausify','-f','docker-compose.yml','-f',$overridePath)
$before = (docker inspect legal_risk_db | ConvertFrom-Json)[0]
$mount = @($before.Mounts | Where-Object Destination -eq '/var/lib/postgresql/data')
if ($before.Config.Labels.'com.docker.compose.project' -ne 'clausify' -or
    $before.Config.Labels.'com.docker.compose.service' -ne 'db' -or
    $mount.Count -ne 1 -or $mount[0].Name -ne 'clausify_pgdata') { throw 'Unexpected container or data volume' }
$image = (docker image inspect $before.Config.Image | ConvertFrom-Json)[0].Id
if ($image -ne $before.Image) { throw 'Local image tag changed' }
docker exec --user postgres legal_risk_db test -s /var/lib/postgresql/data/PG_VERSION
if ($LASTEXITCODE) { throw 'Could not verify initialized database' }
$model = (docker compose @compose config --format json | ConvertFrom-Json)
$binding = @($model.services.db.ports)
if ($LASTEXITCODE -or $binding.Count -ne 1 -or $binding[0].host_ip -ne '127.0.0.1' -or
    $binding[0].published -ne '5433' -or $binding[0].target -ne 5432 -or
    -not $model.volumes.pgdata.external -or $model.volumes.pgdata.name -ne 'clausify_pgdata') {
    throw 'Unexpected rendered Compose configuration'
}
docker compose @compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 90 db
if ($LASTEXITCODE) { throw 'Database did not become ready. Keep writes paused.' }
docker port legal_risk_db 5432/tcp
```

Expect only `127.0.0.1:5433`. Confirm the mounted volume and row counts again. The database is unavailable during recreation and readiness checks. Remove any unnecessary application firewall allows only after identifying the exact rules and checking other workloads that share them. The loopback binding requires no new inbound allow rule. From a separate host, `Test-NetConnection <Windows-LAN-IP> -Port 5433` must report `TcpTestSucceeded : False`.

In a protected terminal, enter `docker exec -it --user postgres legal_risk_db psql -X -U postgres -d legal_risk_analyzer`. Provision the roles and set their passwords interactively from the vault:

```sql
SET password_encryption = 'scram-sha-256';
CREATE ROLE clausify_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE clausify_checkpoint LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
\password clausify_runtime
\password clausify_checkpoint
```

Probe TCP from the Windows service host using one restricted login and run `SELECT host(inet_client_addr());`. The pre-cutover probe via `127.0.0.1:5433` saw Docker gateway `172.22.0.1`. Use the source observed **after** recreation. Check that `SHOW hba_file` points to `/var/lib/postgresql/data/pg_hba.conf`, that no additional database consumers or replication need access, and that the owner can connect as OS user postgres. Inspect `pg_stat_activity`, `pg_stat_replication`, and `pg_replication_slots` before removing all other auth rules. Then stage this local-only HBA policy:

```powershell
$clientIp = Read-Host 'IPv4 source reported by PostgreSQL from the post-recreate Windows TCP connection'
$parsed = $null
if (-not [Net.IPAddress]::TryParse($clientIp,[ref]$parsed) -or
    $parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or $parsed.ToString() -ne $clientIp) {
    throw 'Expected the exact IPv4 address observed by PostgreSQL'
}
@"
local all postgres peer
host legal_risk_analyzer clausify_runtime,clausify_checkpoint $clientIp/32 scram-sha-256
"@ | docker exec -i --user postgres legal_risk_db sh -ec 'umask 077; set -C; cat > /var/lib/postgresql/data/pg_hba.phase1d.next'
if ($LASTEXITCODE) { throw 'Could not stage HBA file' }
docker exec --user postgres legal_risk_db sh -ec 'cd /var/lib/postgresql/data; test ! -e pg_hba.pre-phase1d.conf; cp -p pg_hba.conf pg_hba.pre-phase1d.conf; mv pg_hba.phase1d.next pg_hba.conf'
if ($LASTEXITCODE) { throw 'Could not install HBA file' }
docker exec --user postgres legal_risk_db psql -X -U postgres -d legal_risk_analyzer -v ON_ERROR_STOP=1 -c 'SELECT line_number,type,database,user_name,address,auth_method,error FROM pg_hba_file_rules ORDER BY line_number'
```

Expect two rules with no errors. If validation fails, restore the saved file before reloading. Otherwise run `docker exec --user postgres legal_risk_db psql -X -U postgres -d legal_risk_analyzer -Atqc 'SELECT pg_reload_conf()'` and expect `t`. Reconnect through the owner socket and both service TCP paths. The correct passwords must authenticate, incorrect passwords must fail with `28P01`, and the owner must be denied over TCP. The HBA reload does not restart PostgreSQL. Stop on an unexpected source, caller, or auth result. Since PostgreSQL TLS is currently off, this HBA plan depends on loopback publication and same-host clients.

Use the following probe from the project root, with the appropriate vault-provisioned environment for each restricted role. The probe selects only identity and source metadata. For the source discovery before the HBA reload, use the successful connection portion only.

```powershell
@'
const { Client } = require('./backend/node_modules/pg');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
async function connect(uri) {
  const connection = new Client({connectionString:uri.toString(),connectionTimeoutMillis:4000,
    options:'-c default_transaction_read_only=on'});
  try {
    await connection.connect();
    const { rows: [row] } = await connection.query(
      'SELECT current_user AS role, current_database() AS db, host(inet_client_addr()) AS source');
    return row;
  } finally { await connection.end(); }
}
async function denied(uri, expectedCode) {
  try { await connect(uri); } catch (error) { return error.code === expectedCode; }
  return false;
}
(async () => {
  const checkpoint = Boolean(process.env.CHECKPOINT_DATABASE_URL);
  const role = checkpoint ? 'clausify_checkpoint' : 'clausify_runtime';
  const uri = new URL(checkpoint ? process.env.CHECKPOINT_DATABASE_URL : process.env.DATABASE_URL);
  assert.ok(uri.username === role && uri.hostname === '127.0.0.1' && uri.port === '5433'
    && uri.pathname === '/legal_risk_analyzer');
  const identity = await connect(uri);
  assert.ok(identity.role === role && identity.db === 'legal_risk_analyzer');
  console.log(identity);
  const wrong = new URL(uri);
  wrong.password = randomUUID();
  assert.ok(await denied(wrong, '28P01'));
  wrong.username = 'postgres';
  assert.ok(await denied(wrong, '28000'));
  console.log('PASS incorrect password and TCP owner rejected');
})().catch(() => { console.error('Restricted connection probe failed'); process.exitCode = 1; });
'@ | node -
```

Allow a maintenance window for backups, recreation, DDL and client verification. A 30–60 minute planning allowance is reasonable for this local installation, with a 90-second database readiness gate. These are planning limits. Actual cutover downtime was not measured. Keep writes paused until all steps pass.

## 4. Apply migrations and verify privileges

From the project root under an explicitly selected migration-owner connection, run only the allowlisted scripts. The example is for a deployment with `001` present and `002` through `006` absent. The roles must already exist. Reconcile any partial migration state before selecting scripts. A database already through `005` needs only `006`.

```powershell
$scripts = @(
    'db/migrations/002_evidence.sql', 'db/evidence_runtime_grants.sql',
    'db/migrations/003_frozen_submissions.sql', 'db/submission_runtime_grants.sql',
    'db/migrations/004_evidence_verification.sql', 'db/verification_runtime_grants.sql',
    'db/migrations/005_associate_signing.sql', 'db/signing_runtime_grants.sql',
    'db/migrations/006_manual_clause_edits.sql'
)
$sql = "SET LOCAL lock_timeout = '5s';`n" +
    (($scripts | ForEach-Object { Get-Content -LiteralPath $_ -Raw -ErrorAction Stop }) -join "`n")
$sql | docker exec -i --user postgres legal_risk_db psql -X -U postgres -d legal_risk_analyzer `
    --single-transaction -v ON_ERROR_STOP=1 -v db_name=legal_risk_analyzer `
    -v runtime_role=clausify_runtime -v checkpoint_role=clausify_checkpoint -f -
if ($LASTEXITCODE) { throw 'Migration failed. Keep writes paused.' }
```

Confirm the three evidence tables, seven Phase 1D functions including `public.record_contract_evidence`, and the enabled snapshot scope trigger. Confirm the five new signing, challenge, report, and mail tables and the deferred signing guards from `005`. Confirm the saved business counts and zero new evidence rows before the smoke test. The generic migration runner replays the base schema and every numbered migration, so this rollout uses the explicit list above.

From the new services' actual connections, check `SELECT current_user, current_database();`. Expect `clausify_runtime` from Node and FastAPI and `clausify_checkpoint` from the publisher. Confirm that the runtime role can call the scoped evidence functions and has no direct evidence-table privileges. Confirm checkpoint event SELECT, no event or snapshot writes, and outbox updates limited to `delivered_at` and `next_attempt_at`. Stop on an owner login, a missing grant, or an unexpected grant.

The following verification queries can run in the owner socket session. Expect both role rows to describe restricted logins, zero membership rows, and all seven privilege checks to return true:

```sql
SELECT rolname, rolcanlogin, NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR
  rolreplication OR rolbypassrls) AS restricted
FROM pg_roles WHERE rolname IN ('clausify_runtime','clausify_checkpoint') ORDER BY rolname;
SELECT pg_get_userbyid(member) AS member_name, pg_get_userbyid(roleid) AS granted_role
FROM pg_auth_members WHERE pg_get_userbyid(member) IN ('clausify_runtime','clausify_checkpoint');
SELECT
  has_function_privilege('clausify_runtime','public.read_submission_evidence(uuid,uuid,uuid)','EXECUTE') AS scoped_read,
  NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['public.evidence_events','public.evidence_snapshots','public.checkpoint_outbox']) AS n(table_name)
    WHERE has_table_privilege('clausify_runtime',n.table_name,'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
  ) AS runtime_no_direct_evidence,
  has_table_privilege('clausify_checkpoint','public.evidence_events','SELECT') AS checkpoint_reads_events,
  NOT has_table_privilege('clausify_checkpoint','public.evidence_events','INSERT, UPDATE, DELETE, TRUNCATE') AS events_protected,
  NOT has_table_privilege('clausify_checkpoint','public.evidence_snapshots','SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS snapshots_protected,
  has_column_privilege('clausify_checkpoint','public.checkpoint_outbox','delivered_at','UPDATE') AND
    has_column_privilege('clausify_checkpoint','public.checkpoint_outbox','next_attempt_at','UPDATE') AS checkpoint_can_ack,
  NOT has_column_privilege('clausify_checkpoint','public.checkpoint_outbox','event_sequence','UPDATE') AND
    NOT has_column_privilege('clausify_checkpoint','public.checkpoint_outbox','contract_id','UPDATE') AS outbox_identity_protected;
```

## 5. Start and prove the end-to-end path

Set Node and FastAPI `DATABASE_URL` to the restricted credentials, preserve their matching `INTERNAL_API_KEY`, and give both processes the same absolute `UPLOAD_DIR`. Configure Node's `JWT_SECRET` and `AI_SERVICE_URL` and retain the intended FastAPI model/provider configuration. Provide `CHECKPOINT_STORE_DIR`, `CHECKPOINT_STORE_ID`, and `CHECKPOINT_PUBLIC_KEY_FILE` to the API, publisher, and auditor. Provide `CHECKPOINT_DATABASE_URL` only to the publisher and auditor and `CHECKPOINT_PRIVATE_KEY_FILE` only to the publisher. The checkpoint CLI reads process variables directly. Use a fresh service launch with the intended identity and secret configuration.

Supply credentials through the vault into each process environment. Use numeric `127.0.0.1:5433`, database `legal_risk_analyzer`, and a URI-encoded password. Avoid placing secrets in commands, terminal history, service arguments, or broad-readable dotenv files. Process settings override dotenv values. Check that the launches explicitly receive their expected role and all security-sensitive variables. Use the existing application modules with the following launch commands, in separate service sessions. The default Node launcher does not accept a bind host, the root `dev:ai` script binds all interfaces, and the base Compose application services use the database owner. This rollout starts only the database through Compose.

```powershell
# FastAPI session, from the project root with its environment already provisioned
Set-Location ai-service
@'
import os
from urllib.parse import urlsplit
import uvicorn
try:
    for key in ("DATABASE_URL", "INTERNAL_API_KEY", "UPLOAD_DIR"):
        assert os.environ.get(key), key
    assert urlsplit(os.environ["DATABASE_URL"]).username == "clausify_runtime"
    from app.db import get_db
    with get_db() as db:
        assert db.execute("SELECT current_user, current_database()").fetchone() == ("clausify_runtime", "legal_risk_analyzer")
except Exception:
    raise SystemExit("Restricted FastAPI startup failed") from None
uvicorn.run("app.main:app", host="127.0.0.1", port=8000)
'@ | .\.venv\Scripts\python.exe -B -
```

```powershell
# Node session, from the project root with its environment already provisioned
Set-Location backend
@'
const assert = require('node:assert/strict');
(async () => {
  for (const key of ['DATABASE_URL','INTERNAL_API_KEY','JWT_SECRET','AI_SERVICE_URL','UPLOAD_DIR',
    'CHECKPOINT_STORE_DIR','CHECKPOINT_STORE_ID','CHECKPOINT_PUBLIC_KEY_FILE',
    'SIGNING_OTP_PEPPER','SMTP_HOST','SMTP_USER','SMTP_PASSWORD','SMTP_FROM']) assert.ok(process.env[key], key);
  assert.ok(new URL(process.env.DATABASE_URL).username === 'clausify_runtime');
  const db = require('./src/config/db');
  assert.ok(!Object.hasOwn(process.env, 'CHECKPOINT_PRIVATE_KEY_FILE'));
  assert.ok(!Object.hasOwn(process.env, 'CHECKPOINT_DATABASE_URL'));
  const app = require('./src/app');
  const { rows: [row] } = await db.query('SELECT current_user AS role, current_database() AS db');
  assert.deepEqual(row, {role:'clausify_runtime', db:'legal_risk_analyzer'});
  const listener = app.listen(3000, '127.0.0.1', () => console.log('Node ready on 127.0.0.1:3000'));
  listener.on('error', () => { console.error('Restricted Node listener failed'); process.exit(1); });
})().catch(() => { console.error('Restricted Node startup failed'); process.exit(1); });
'@ | node -
```

Check `Invoke-RestMethod http://127.0.0.1:8000/health` for a connected database and `Invoke-RestMethod http://127.0.0.1:3000/api/health` for an HTTP response. The Node startup query proves its DB login. The Node health route alone does not. Use `Get-NetTCPConnection -State Listen` to check 3000 and 8000 both bind on IPv4 loopback. Verify off-host denial separately for both ports.

1. Under the publisher identity, run `node backend/scripts/checkpoints.js init` once on the approved empty witness. Expect a signed marker and no fallback location.
2. On an isolated rollout candidate, upload a synthetic PDF, allow analysis to finish, update a finding, submit, and make a Partner decision. Before publication expect `PENDING_CHECKPOINT`. Run `node backend/scripts/checkpoints.js publish`, then `node backend/scripts/checkpoints.js audit`. Expect `PUBLISHED`, a drained outbox, and a successful audit.
3. Verify the authorized submission at `GET /api/contracts/:id/evidence/:snapshotId/verify`. Expect `VERIFIED_THROUGH_CHECKPOINT` and rejection from an unrelated tenant. Export using the corresponding `/export` route. Copy the trusted receipt from the witness independently of the archive and run `node backend/scripts/verify-evidence.js evidence.tar trusted-public.pem trusted-receipt.json <trusted-store-uuid>`. Expect exit zero.
4. Rehearse witness loss, receipt replay after a failed acknowledgement, and restoring the independent inventory. Confirm the target PDF backup and key recovery routines. Schedule publisher and audit jobs and alert on old pending rows, failed verification, missing receipts, or an unavailable witness.

Provision the SMTP settings and OTP pepper from the signed review section of the README. Schedule the review-mail worker in addition to the checkpoint publisher and inventory audit. The smoke submission requires an enrolled browser key, a registered-address OTP, an assigned Partner, and a submission checkpoint. The finalized report becomes available after the terminal decision is checkpointed.

Keep normal writes closed until production role checks, ACL checks, and smoke checks against the deployed configuration pass. After approval, use one authorized contract as a controlled pilot and verify its evidence through the witness before broad access. Treat production evidence created by a pilot as retained evidence. A rehearsal with mock AI providers validates workflow integration. Provider availability and production service-account placement need their own checks.

## 6. Rollback and recovery

An error in the SQL transaction rolls back its migration and grant changes. Roles provisioned beforehand remain. After a successful migration, keep the additive schema intact while resolving service or grant failures. If durable evidence already exists, keep writes paused during rollback to any version that cannot append the same evidence. Preserve the witness and original PDFs.

If the HBA policy fails, retain loopback publication and restore the saved file from within the pinned volume: `docker exec --user postgres legal_risk_db cp -p /var/lib/postgresql/data/pg_hba.pre-phase1d.conf /var/lib/postgresql/data/pg_hba.conf`. Validate and reload from the owner session. Keep user writes paused while trust rules are active. If recreation fails, inspect the container's mount and image before retrying. Use the existing external volume and the loopback override. An empty volume, a different image, or a port taken by another process is a stop condition.

Restore suspected database loss to a separate instance first. Audit it against the retained independent inventory and recover missing committed events before cutover. For witness loss, restore the original signed marker, store ID, public key, and receipts. Do not initialize a new empty witness over lost evidence. Quarantine a compromised witness key and preserve historical receipts, pinned keys, and independently retained backups during an approved key transition.

An independently retained checkpoint can expose changes to witnessed history. Before publication, the shared runtime role and database owner remain trusted for evidence creation. The checkpoint database role can affect outbox scheduling and acknowledgement. A witness on the same Windows host shares the host administrator's trust boundary. Witness receipts do not establish a human signer's identity.
