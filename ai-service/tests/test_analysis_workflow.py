import asyncio
import hashlib
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.routers import analyze, ingest
from app.schemas import AnalyzeRequest, IngestRequest
from app.services import analysis_workflow
from app.services import verified_upload


CONTRACT_ID = '1e27bb49-67a8-4d65-a2f2-6fb779efaf11'
REVISION = '1000000000.000001'


class FakeDatabase:
    def __init__(self):
        self.status = 'processing'
        self.revision = REVISION
        self.file_path = 'fixture.pdf'
        self.file_hash = None
        self.template_id = 'template'
        self.template_version = 1
        self.ingested = analysis_workflow.ingestion_fingerprint(
            REVISION, analysis_workflow.AnalysisInputs(self.file_path, self.file_hash, self.template_id, None, None, 1), self.template_version,
        )
        self.statements = []
        self.outcomes = []
        self.in_transaction = False
        self.row = None
        self.fail_at = None
        self.evidence_parameters = None

    @contextmanager
    def connect(self):
        yield self

    @contextmanager
    def transaction(self):
        self.in_transaction = True
        try:
            yield
        except Exception:
            self.outcomes.append('rollback')
            raise
        else:
            self.outcomes.append('commit')
        finally:
            self.in_transaction = False

    @contextmanager
    def cursor(self):
        yield self

    def execute(self, query, params):
        sql = ' '.join(query.split())
        self.statements.append(sql)
        if sql.startswith('SELECT file_path'):
            assert "status = 'processing' AND EXTRACT(EPOCH FROM updated_at)::text = %s" in sql
            assert ('FOR UPDATE' in sql) == self.in_transaction
            self.row = (self.file_path, self.file_hash, self.template_id, None, self.ingested, 1) if self.status == 'processing' and params == (CONTRACT_ID, self.revision) else None
        elif sql.startswith('SELECT result FROM analysis_cache'):
            self.row = None
        elif sql.startswith('SELECT version FROM templates'):
            assert 'organization_id = %s::uuid OR organization_id IS NULL' in sql
            self.row = (self.template_version,) if params[0] == 'template' else None
        elif sql.startswith('SELECT count(*) FROM contract_chunks'):
            self.row = (1,)
        else:
            assert self.in_transaction
            if self.fail_at and sql.startswith(self.fail_at):
                raise RuntimeError('mock persistence error')
            if sql.startswith('UPDATE contracts SET page_count'):
                self.ingested = params[1]
            elif sql.startswith('INSERT INTO findings'):
                self.row = ('finding-id',)
            elif sql.startswith('UPDATE contracts SET status'):
                self.row = ('5', '6')
            elif sql.startswith('SELECT public.record_contract_evidence'):
                self.evidence_parameters = params

    def executemany(self, query, params):
        for args in params:
            self.execute(query, args)

    def fetchone(self):
        return self.row


@pytest.fixture
def fake_db(monkeypatch):
    db = FakeDatabase()
    monkeypatch.setattr(analysis_workflow, 'get_db', db.connect)
    monkeypatch.setattr(analyze, 'get_db', db.connect)
    monkeypatch.setattr(analyze, 'verify_internal_key', lambda key: None)
    monkeypatch.setattr(ingest, 'verify_internal_key', lambda key: None)
    return db


@pytest.mark.parametrize('status', ['escalated', 'approved', 'rejected', 'in_review'])
def test_protected_or_review_state_rejects_analysis_before_work(fake_db, monkeypatch, status):
    fake_db.status = status
    monkeypatch.setattr(analyze, 'get_llm', lambda: pytest.fail('stale analysis started'))
    req = AnalyzeRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)
    with pytest.raises(HTTPException) as error:
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert error.value.status_code == 409
    assert len(fake_db.statements) == 1


def test_delayed_ingestion_cannot_replace_existing_chunks(fake_db, monkeypatch, tmp_path):
    prepare_upload(fake_db, monkeypatch, tmp_path)
    monkeypatch.setattr(ingest, 'extract_text_by_pages', lambda *args, **kwargs: [])

    def embed_batch(chunks):
        fake_db.status = 'approved'
        return []

    monkeypatch.setattr(ingest, 'get_embedder', lambda: SimpleNamespace(embed_batch=embed_batch))
    req = IngestRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)
    with pytest.raises(HTTPException) as error:
        asyncio.run(ingest.ingest_contract(req, x_internal_key=None))
    assert error.value.status_code == 409
    assert fake_db.statements[-1].endswith('FOR UPDATE')
    assert not any(sql.startswith(('DELETE', 'INSERT', 'UPDATE')) for sql in fake_db.statements)
    assert fake_db.outcomes == ['commit', 'rollback']


def prepare_analysis(monkeypatch, on_generate=lambda: None):
    def generate_analysis(**kwargs):
        on_generate()
        return {'status': 'FOUND', 'text_span': 'The parties are liable for damage they cause.', 'reason': 'Review damage allocation.'}

    monkeypatch.setattr(analyze, 'get_llm', lambda: SimpleNamespace(generate_analysis=generate_analysis))
    monkeypatch.setattr(analyze, 'CLAUSE_CONFIG', {'liability': analyze.CLAUSE_CONFIG['liability']})
    monkeypatch.setattr(analyze, 'load_source_pages', lambda *_: [(1, '1. Liability\nThe parties are liable for damage they cause.')])
    monkeypatch.setattr(analyze, 'RULES', {})
    monkeypatch.setattr(analyze, 'get_template_clause', lambda *args: None)
    monkeypatch.setattr(analyze, 'get_structured_playbook', lambda *args: None)
    return AnalyzeRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)


@pytest.mark.parametrize('status, revision', [('escalated', REVISION), ('processing', '1000000000.000002')])
def test_delayed_analysis_cannot_publish_findings_or_cache(fake_db, monkeypatch, status, revision):
    def advance_workflow():
        fake_db.status = status
        fake_db.revision = revision

    req = prepare_analysis(monkeypatch, advance_workflow)
    with pytest.raises(HTTPException) as error:
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert error.value.status_code == 409
    assert fake_db.statements[-1].endswith('FOR UPDATE')
    assert not any(sql.startswith(('DELETE', 'INSERT', 'UPDATE')) for sql in fake_db.statements)
    assert fake_db.outcomes == ['commit', 'rollback']


def test_active_analysis_publishes_findings_cache_and_status_in_one_transaction(fake_db, monkeypatch):
    req = prepare_analysis(monkeypatch)
    result = asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert len(result.findings) == 1
    locked = max(i for i, sql in enumerate(fake_db.statements) if sql.endswith('FOR SHARE'))
    assert len(fake_db.statements[locked + 1:]) == 5
    assert [sql.split()[:3] for sql in fake_db.statements[locked + 1:-1]] == [
        ['DELETE', 'FROM', 'findings'], ['INSERT', 'INTO', 'findings'],
        ['INSERT', 'INTO', 'analysis_cache'], ['UPDATE', 'contracts', 'SET'],
    ]
    assert fake_db.evidence_parameters[:3] == (CONTRACT_ID, '5', '6')
    assert 'finding-id' in fake_db.evidence_parameters[3]
    assert fake_db.ingested in fake_db.evidence_parameters[4]
    assert fake_db.outcomes == ['commit', 'commit']


def test_analysis_persistence_failure_rolls_back_before_publishing_status(fake_db, monkeypatch):
    req = prepare_analysis(monkeypatch)
    fake_db.fail_at = 'INSERT INTO findings'
    with pytest.raises(RuntimeError, match='mock persistence error'):
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert fake_db.outcomes == ['commit', 'rollback']
    assert not any(sql.startswith('UPDATE contracts') for sql in fake_db.statements)


def test_analysis_evidence_failure_rolls_back_publication(fake_db, monkeypatch):
    req = prepare_analysis(monkeypatch)
    fake_db.fail_at = 'SELECT public.record_contract_evidence'
    with pytest.raises(RuntimeError, match='mock persistence error'):
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert any(sql.startswith('UPDATE contracts') for sql in fake_db.statements)
    assert fake_db.outcomes == ['commit', 'rollback']


def prepare_upload(db, monkeypatch, tmp_path):
    source = tmp_path / 'fixture.pdf'
    content = b'%PDF-1.7\nverified contents\n'
    source.write_bytes(content)
    db.file_path = str(source)
    db.file_hash = hashlib.sha256(content).hexdigest()
    db.ingested = None
    monkeypatch.setattr(verified_upload.settings, 'upload_dir', str(tmp_path))
    return source, content


@pytest.mark.parametrize('model, field', [(IngestRequest, 'file_path'), (AnalyzeRequest, 'template_id')])
def test_internal_request_rejects_substituted_inputs(model, field):
    with pytest.raises(ValidationError):
        model(contract_id=CONTRACT_ID, analysis_revision=REVISION, **{field: 'substitution'})


@pytest.mark.parametrize('template_id', [None, 'foreign-template'])
def test_analysis_refuses_missing_or_out_of_scope_templates(fake_db, monkeypatch, template_id):
    fake_db.template_id = template_id
    monkeypatch.setattr(analyze, 'get_llm', lambda: pytest.fail('unauthorized analysis started'))
    req = AnalyzeRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)
    with pytest.raises(HTTPException) as error:
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert error.value.detail['error']['code'] == 'ANALYSIS_TEMPLATE_REQUIRED'


@pytest.mark.parametrize('field, value', [('file_hash', 'changed'), ('template_id', 'replacement'), ('template_version', 2)])
def test_analysis_rejects_inputs_changed_during_the_run(fake_db, monkeypatch, field, value):
    req = prepare_analysis(monkeypatch, lambda: setattr(fake_db, field, value))
    with pytest.raises(HTTPException) as error:
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert error.value.detail['error']['code'] == 'STALE_ANALYSIS_INPUTS'
    assert not any(sql.startswith(('DELETE', 'INSERT', 'UPDATE')) for sql in fake_db.statements)


def test_ingestion_verifies_digest_and_reuses_published_chunks(fake_db, monkeypatch, tmp_path):
    source, original = prepare_upload(fake_db, monkeypatch, tmp_path)
    req = IngestRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)
    source.write_bytes(b'%PDF-1.7\nsubstituted bytes')
    with pytest.raises(HTTPException) as error:
        asyncio.run(ingest.ingest_contract(req, x_internal_key=None))
    assert error.value.detail['error']['code'] == 'CONTRACT_FILE_INTEGRITY_ERROR'
    assert not any(sql.startswith('DELETE') for sql in fake_db.statements)

    source.write_bytes(original)

    def parse_snapshot(snapshot, **kwargs):
        source.write_bytes(b'%PDF-1.7\nchanged after snapshot')
        assert snapshot.read() == original
        return [(1, 'A test clause.')]

    monkeypatch.setattr(ingest, 'extract_text_by_pages', parse_snapshot)
    monkeypatch.setattr(ingest, 'get_embedder', lambda: SimpleNamespace(embed_batch=lambda chunks: [[0]]))
    first = asyncio.run(ingest.ingest_contract(req, x_internal_key=None))
    second = asyncio.run(ingest.ingest_contract(req, x_internal_key=None))
    assert first == second
    assert sum(sql.startswith('DELETE FROM contract_chunks') for sql in fake_db.statements) == 1


def test_analysis_rejects_template_changed_between_ingestion_and_analysis(fake_db, monkeypatch):
    fake_db.template_version += 1
    monkeypatch.setattr(analyze, 'get_llm', lambda: pytest.fail('analysis accepted an unbound template version'))
    req = AnalyzeRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)
    with pytest.raises(HTTPException) as error:
        asyncio.run(analyze.analyze_contract(req, x_internal_key=None))
    assert error.value.detail['error']['code'] == 'STALE_ANALYSIS_INPUTS'


def test_concurrent_ingestion_reuses_the_first_publication(fake_db, monkeypatch, tmp_path):
    prepare_upload(fake_db, monkeypatch, tmp_path)
    monkeypatch.setattr(ingest, 'extract_text_by_pages', lambda pdf, **kwargs: [(1, 'A test clause.')])

    def embed_batch(chunks):
        inputs = analysis_workflow.AnalysisInputs(fake_db.file_path, fake_db.file_hash, fake_db.template_id, None, None, 1)
        fake_db.ingested = analysis_workflow.ingestion_fingerprint(REVISION, inputs, fake_db.template_version)
        return [[0]]

    monkeypatch.setattr(ingest, 'get_embedder', lambda: SimpleNamespace(embed_batch=embed_batch))
    result = asyncio.run(ingest.ingest_contract(IngestRequest(contract_id=CONTRACT_ID, analysis_revision=REVISION)))
    assert result.chunk_count == 1
    assert not any(sql.startswith(('DELETE', 'INSERT', 'UPDATE')) for sql in fake_db.statements)
