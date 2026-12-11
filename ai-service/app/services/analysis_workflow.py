from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from json import dumps
from uuid import UUID

from fastapi import HTTPException

from ..db import get_db


@dataclass(frozen=True)
class AnalysisInputs:
    file_path: str
    file_hash: str | None
    template_id: UUID | None
    organization_id: UUID | None
    ingested_fingerprint: str | None
    page_count: int

    @property
    def identity(self):
        return self.file_path, self.file_hash, self.template_id, self.organization_id


def ingestion_fingerprint(revision, inputs, benchmark_version):
    fields = (revision, *inputs.identity, benchmark_version)
    return sha256(dumps(fields, default=str, separators=(',', ':')).encode('utf-8')).hexdigest()


def analysis_conflict(code, message):
    return HTTPException(status_code=409, detail={"error": {"code": code, "message": message}})


def _lock_active_analysis(cur, contract_id: str, revision: str):
    cur.execute("""
        SELECT file_path, file_hash, template_id, organization_id, analysis_ingested_fingerprint, page_count FROM contracts
        WHERE id = %s AND status = 'processing' AND EXTRACT(EPOCH FROM updated_at)::text = %s
        FOR UPDATE
    """, (contract_id, revision))
    row = cur.fetchone()
    if row is None:
        raise analysis_conflict('STALE_ANALYSIS_RUN', 'This analysis run is no longer active')
    return AnalysisInputs(*row)


@contextmanager
def analysis_write_transaction(contract_id: str, revision: str):
    # Recheck under the same parent row lock used by the backend workflow.
    with get_db() as conn, conn.transaction(), conn.cursor() as cur:
        yield cur, _lock_active_analysis(cur, contract_id, revision)


def template_version(cur, inputs, *, lock=False):
    sql = """
        SELECT version FROM templates WHERE id = %s AND status IN ('active', 'archived')
        AND (organization_id = %s::uuid OR organization_id IS NULL)
    """
    if lock:
        sql += " FOR SHARE"
    cur.execute(sql, (inputs.template_id, inputs.organization_id))
    row = cur.fetchone()
    if row is None:
        raise analysis_conflict('ANALYSIS_TEMPLATE_REQUIRED', 'The contract has no eligible benchmark template')
    return row[0]
