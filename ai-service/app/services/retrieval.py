from typing import List, Dict, Any, Optional
from ..db import get_db
from .embeddings import get_embedder

RULE_TERMS = {
    'liability': 'liab|negligen|breach|damages', 'auto_renewal': 'renew', 'termination': 'terminat',
    'payment_terms': 'invoice|payment|payable|interest|late fee|net[ -]*10',
    'ip_ownership': 'ownership|deliverables|work product|assign', 'data_protection': 'breach|encryption|privacy|security',
    'confidentiality': 'confidential|customer (data|information)|sell|advertis',
    'governing_law': 'jurisdiction|venue|governing law|forum',
}


def retrieve_rule_chunks(contract_id, clause_type):
    # Vocabulary that differs from the vector query (e.g. "liable") must still reach the rule engine.
    if clause_type not in RULE_TERMS:
        return []
    with get_db() as conn, conn.cursor() as cur:
        cur.execute('''SELECT id, page, text FROM contract_chunks
                       WHERE contract_id = %s AND text ~* %s
                       ORDER BY chunk_index LIMIT 160''', (contract_id, RULE_TERMS[clause_type]))
        return [{'id': str(row[0]), 'page': row[1], 'text': row[2]} for row in cur.fetchall()]

def retrieve_contract_chunks(
    contract_id: str,
    query_text: str,
    top_k: int = 4
) -> List[Dict[str, Any]]:
    """
    Retrieves the top-k most semantically relevant chunks for a contract using cosine distance (<=>).
    """
    embedder = get_embedder()
    query_vector = embedder.embed_text(query_text)

    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, chunk_index, page, char_start, char_end, text, (embedding <=> %s::vector) AS distance
                FROM contract_chunks
                WHERE contract_id = %s
                ORDER BY embedding <=> %s::vector
                LIMIT %s
                """,
                (query_vector, contract_id, query_vector, top_k)
            )
            rows = cur.fetchall()

            chunks: List[Dict[str, Any]] = []
            for row in rows:
                chunks.append({
                    "id": str(row[0]),
                    "chunk_index": row[1],
                    "page": row[2],
                    "char_start": row[3],
                    "char_end": row[4],
                    "text": row[5],
                    "distance": float(row[6]) if row[6] is not None else 0.0
                })

            return chunks

def get_template_clause(template_id: str, clause_type: str) -> Optional[Dict[str, Any]]:
    """Fetches the approved safe template clause for a given clause type."""
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, template_id, clause_type, title, text, is_required, version
                FROM template_clauses
                WHERE template_id = %s AND (clause_type = %s OR (%s = 'liability' AND clause_type = 'limitation_of_liability'))
                ORDER BY (clause_type = %s) DESC, id
                LIMIT 1
                """,
                (template_id, clause_type, clause_type, clause_type)
            )
            row = cur.fetchone()
            if not row:
                return None
            return {
                "id": str(row[0]),
                "template_id": str(row[1]),
                "clause_type": row[2],
                "title": row[3],
                "text": row[4],
                "is_required": row[5],
                "version": row[6]
            }


def get_structured_playbook(inputs, expected_version):
    # One statement yields a consistent catalog supplied by the authoritative selected template.
    with get_db() as conn, conn.cursor() as cur:
        cur.execute('''SELECT t.id, t.name, t.version, t.playbook_profile,
                         jsonb_agg(jsonb_build_object('id', c.id, 'clause_type', c.clause_type,
                           'title', c.title, 'text', c.text, 'is_required', c.is_required,
                           'version', c.version, 'comparison', c.comparison) ORDER BY c.clause_type)
                       FROM templates t JOIN template_clauses c ON c.template_id=t.id
                       WHERE t.id=%s AND t.organization_id IS NULL AND t.playbook_profile IS NOT NULL AND t.version=%s
                       GROUP BY t.id''', (inputs.template_id, expected_version))
        row = cur.fetchone()
    if row is None:
        return None
    return dict(id=str(row[0]), name=row[1], version=str(row[2]), profile=row[3], items=row[4])
