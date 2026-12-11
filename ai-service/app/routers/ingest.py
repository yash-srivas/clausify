from fastapi import APIRouter, HTTPException, Header, status
from ..schemas import IngestRequest, IngestResponse
from ..config import settings
from ..services.analysis_workflow import analysis_conflict, analysis_write_transaction, ingestion_fingerprint, template_version
from ..services.verified_upload import verified_upload
from ..services.pdf_parser import extract_text_by_pages, NoExtractableTextException
from ..services.chunker import Chunker
from ..services.embeddings import get_embedder

router = APIRouter(prefix="", tags=["Ingestion"])

def verify_internal_key(x_internal_key: str = Header(None)):
    if not x_internal_key or x_internal_key != settings.internal_api_key:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": {"code": "UNAUTHORIZED", "message": "Invalid or missing X-Internal-Key"}}
        )

@router.post("/ingest", response_model=IngestResponse)
async def ingest_contract(
    req: IngestRequest,
    x_internal_key: str = Header(None)
):
    verify_internal_key(x_internal_key)
    with analysis_write_transaction(req.contract_id, req.analysis_revision) as (cur, inputs):
        fingerprint = ingestion_fingerprint(req.analysis_revision, inputs, template_version(cur, inputs, lock=True))
        if inputs.ingested_fingerprint is not None:
            require_matching_ingestion(inputs.ingested_fingerprint, fingerprint)
            return existing_ingestion(cur, req.contract_id, inputs.page_count)

    # 1. Parse PDF page by page
    try:
        with verified_upload(inputs.file_path, inputs.file_hash) as pdf:
            pages = extract_text_by_pages(pdf, min_char_threshold=200)
    except HTTPException:
        raise
    except NoExtractableTextException as e:
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail={"error": {"code": "NO_EXTRACTABLE_TEXT", "message": str(e)}}
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={"error": {"code": "PDF_PARSE_ERROR", "message": f"Failed to parse PDF: {str(e)}"}}
        )

    # 2. Chunk text without crossing page boundaries
    chunker = Chunker()
    chunks = chunker.chunk_contract_pages(req.contract_id, pages)

    # 3. Compute Embeddings in batches
    embedder = get_embedder()
    chunk_texts = [c["text"] for c in chunks]
    embeddings = embedder.embed_batch(chunk_texts)

    # 4. Insert into database idempotently (delete old chunks first)
    with analysis_write_transaction(req.contract_id, req.analysis_revision) as (cur, current):
        current_fingerprint = ingestion_fingerprint(req.analysis_revision, current, template_version(cur, current, lock=True))
        require_matching_ingestion(current_fingerprint, fingerprint)
        if current.ingested_fingerprint is not None:
            require_matching_ingestion(current.ingested_fingerprint, fingerprint)
            return existing_ingestion(cur, req.contract_id, current.page_count)
        cur.execute("DELETE FROM contract_chunks WHERE contract_id = %s", (req.contract_id,))

        for chunk_data, emb in zip(chunks, embeddings):
            cur.execute(
                """
                INSERT INTO contract_chunks (
                    contract_id, chunk_index, page, char_start, char_end, text, embedding
                ) VALUES (%s, %s, %s, %s, %s, %s, %s::vector)
                """,
                (
                    chunk_data["contract_id"],
                    chunk_data["chunk_index"],
                    chunk_data["page"],
                    chunk_data["char_start"],
                    chunk_data["char_end"],
                    chunk_data["text"],
                    emb
                )
            )

        cur.execute(
            "UPDATE contracts SET page_count = %s, analysis_ingested_fingerprint = %s WHERE id = %s",
            (len(pages), fingerprint, req.contract_id)
        )

    return IngestResponse(
        contract_id=req.contract_id,
        page_count=len(pages),
        chunk_count=len(chunks)
    )


def existing_ingestion(cur, contract_id, page_count):
    cur.execute('SELECT count(*) FROM contract_chunks WHERE contract_id = %s', (contract_id,))
    return IngestResponse(contract_id=contract_id, page_count=page_count, chunk_count=cur.fetchone()[0])


def require_matching_ingestion(actual, expected):
    if actual != expected:
        raise analysis_conflict('STALE_ANALYSIS_INPUTS', 'The contract inputs changed during ingestion')
