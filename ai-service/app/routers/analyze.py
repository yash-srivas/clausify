import hashlib
import asyncio
from typing import List, Dict, Any, Optional
from fastapi import APIRouter, HTTPException, Header, status
from ..schemas import AnalyzeRequest, AnalyzeResponse, FindingModel, AnalyzeStats
from ..config import settings
from ..db import get_db
from ..services.analysis_workflow import analysis_conflict, analysis_write_transaction, ingestion_fingerprint, template_version
from ..prompts import PROMPT_VERSION
from ..services.retrieval import get_template_clause, get_structured_playbook
from ..services.structured_playbooks import structured_screen
from ..services.scoring import CLAUSE_CONFIG, calculate_grounded_risk_score, grounded_score_details
from ..services.proposal_quality import extracted_profile
from ..services.verifier import verify_quote, supported_explanation, relevant_clause, normalize_for_matching
from ..services.rules import RULES, iter_rule_findings
from ..services.clause_sections import source_sections, document_kind
from ..services.clause_analysis import CONFIRMED, OBSERVATION, SATISFACTORY, SOURCE_REVIEW, analysis_evidence, benchmark_context, missing_benchmark_finding
from ..services.review_coverage import CHECKS, SUPPORT_BENCHMARK_TOPICS, review_safeguard, review_score_state
from ..services.verified_upload import verified_upload
from ..services.pdf_parser import extract_text_by_pages
from ..services.llm import get_llm

router = APIRouter(prefix="", tags=["Analysis"])

def verify_internal_key(x_internal_key: str = Header(None)):
    if not x_internal_key or x_internal_key != settings.internal_api_key:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": {"code": "UNAUTHORIZED", "message": "Invalid or missing X-Internal-Key"}}
        )

def compute_input_hash(chunk_ids: List[str], template_text: str, provider: str, model: str) -> str:
    sorted_ids = ",".join(sorted(chunk_ids))
    content = json_dumps([sorted_ids, template_text, PROMPT_VERSION, provider, model])
    return hashlib.sha256(content.encode("utf-8")).hexdigest()

@router.post("/analyze", response_model=AnalyzeResponse)
async def analyze_contract(
    req: AnalyzeRequest,
    x_internal_key: str = Header(None)
):
    verify_internal_key(x_internal_key)
    with analysis_write_transaction(req.contract_id, req.analysis_revision) as (cur, inputs):
        if inputs.ingested_fingerprint is None:
            raise analysis_conflict('ANALYSIS_INGESTION_REQUIRED', 'Verified ingestion is required for this analysis run')
        selected_version = template_version(cur, inputs, lock=True)
        fingerprint = ingestion_fingerprint(req.analysis_revision, inputs, selected_version)
        if inputs.ingested_fingerprint != fingerprint:
            raise analysis_conflict('STALE_ANALYSIS_INPUTS', 'The verified inputs changed after ingestion')

    pages = load_source_pages(inputs)
    sections = source_sections(pages)
    kind = document_kind(pages, sections)
    llm = get_llm()
    provider = getattr(llm, 'provider', 'not_recorded')
    model = getattr(llm, 'model', 'not_recorded')
    categories = dict.fromkeys([*CLAUSE_CONFIG, *RULES, *CHECKS])
    book = get_structured_playbook(inputs, selected_version)
    benchmark = next((item for item in book['items'] if item['clause_type'] == 'governing_law'), None) if book else get_template_clause(inputs.template_id, 'governing_law')
    context, jurisdiction = benchmark_context(sections, benchmark, provider, kind)
    context["model"] = model

    all_findings = []
    cache_entries = []
    benchmark_topics = set()
    stats = {"clauses_analyzed": len(sections), "findings": 0, "rejected_unverified": 0, "cache_hits": 0}
    if book:
        context['playbook'] = dict(id=book['id'], name=book['name'], version=book['version'],
                                   jurisdiction=book['profile']['jurisdiction'], provenance=book['profile']['provenance'])
        context['policy'] = 'structured-playbook.v1'
        all_findings = structured_screen(book, pages, sections, provider, context)
        if jurisdiction and jurisdiction['analysis_evidence']['status'] == SATISFACTORY:
            jurisdiction = None  # The selected catalog already reviews the law clause.
    else:
        for index, category in enumerate(categories):
            tpl = benchmark if category == 'governing_law' else get_template_clause(inputs.template_id, category)
            template_text = tpl["text"] if tpl else ""
            template_id = tpl["id"] if tpl else None
            if tpl and template_text.strip():
                benchmark_topics.add(category)
            config = CLAUSE_CONFIG.get(category)
            rule_findings = list(iter_rule_findings(category, sections))
            if rule_findings:
                for finding in rule_findings:
                    finding.update(template_clause_id=template_id, verified=True, suggested_rewrite=None,
                                   analysis_evidence=analysis_evidence(CONFIRMED, finding['text_span'], finding['page'],
                                                                       sections, provider, 'operative_rule'))
                    all_findings.append(finding)
                continue

            satisfactory, observation = review_safeguard(category, sections, provider, template_id)
            if satisfactory:
                all_findings.append(satisfactory)
                if observation:
                    all_findings.append(observation)
                continue

            # Model observations are constrained to operative source candidates and require review.
            candidates = []
            if config:
                candidates = [dict(section, id=f"{fingerprint}:{ordinal}") for ordinal, section in enumerate(sections)
                              if relevant_clause(normalize_for_matching(section['text']), category)][:settings.top_k]
            if candidates and provider != 'mock' and config:
                key = compute_input_hash([chunk['id'] for chunk in candidates], template_text, provider, model)
                with get_db() as conn, conn.cursor() as cur:
                    cur.execute("""SELECT result FROM analysis_cache
                                    WHERE contract_id=%s AND clause_type=%s AND input_hash=%s LIMIT 1""",
                                (req.contract_id, category, key))
                    row = cur.fetchone()
                if row:
                    stats["cache_hits"] += 1
                    candidate = row[0]
                else:
                    candidate = llm.generate_analysis(clause_type=category, clause_definition=config['description'],
                                                      safe_template_text=template_text, chunks=candidates, contract_id=req.contract_id)
                    cache_entries.append((req.contract_id, category, key, json_dumps(candidate)))
                finding = ground_finding(category, candidate, candidates, template_text, template_id,
                                         bool(tpl and tpl["is_required"]), provider, kind)
                if finding:
                    all_findings.append(finding)
                    stats["rejected_unverified"] += int(not finding['verified'])
                if settings.analyze_batch_delay_ms > 0 and (index + 1) % max(1, settings.analyze_batch_size) == 0:
                    await asyncio.sleep(settings.analyze_batch_delay_ms / 1000.0)
            elif tpl and tpl["is_required"] and not candidates and category != 'governing_law':
                all_findings.append(missing_benchmark_finding(category, template_id, kind, provider))
    if jurisdiction:
        if jurisdiction['analysis_evidence']['status'] != SATISFACTORY or not any(f['clause_type'] == 'governing_law' and f['risk_level'] for f in all_findings):
            all_findings.append(jurisdiction)

    overall_score, risk_band = calculate_grounded_risk_score(all_findings)
    context['score_state'] = review_score_state(overall_score, all_findings)
    context['score_calculation'] = grounded_score_details(all_findings)
    context['extracted_profile'] = extracted_profile(pages)
    if not book and kind == 'software_support':
        context['benchmark_scope'] = 'relevant_topics_present' if SUPPORT_BENCHMARK_TOPICS <= benchmark_topics else 'limited_support_coverage'
    stats["findings"] = sum(f["analysis_evidence"]["status"] == CONFIRMED for f in all_findings)
    stats['reviewed_clauses'] = sum(f['analysis_evidence']['status'] == SATISFACTORY for f in all_findings)
    stats['observations'] = sum(f['analysis_evidence']['status'] == OBSERVATION for f in all_findings)
    stats["coverage_warnings"] = len(all_findings) - stats["findings"] - stats['reviewed_clauses'] - stats['observations']
    response = AnalyzeResponse(
        contract_id=req.contract_id, overall_risk_score=overall_score, risk_band=risk_band,
        findings=[FindingModel(**f) for f in all_findings], stats=AnalyzeStats(**stats), analysis_context=context,
    )
    # Preserve the previous review until the active run can publish its complete result.
    with analysis_write_transaction(req.contract_id, req.analysis_revision) as (cur, current):
        if current.identity != inputs.identity or current.ingested_fingerprint != fingerprint:
            raise analysis_conflict('STALE_ANALYSIS_INPUTS', 'The contract inputs changed during analysis')
        published_template_version = template_version(cur, current, lock=True)
        if ingestion_fingerprint(req.analysis_revision, current, published_template_version) != fingerprint:
            raise analysis_conflict('STALE_ANALYSIS_INPUTS', 'The contract inputs changed during analysis')
        cur.execute("DELETE FROM findings WHERE contract_id = %s", (req.contract_id,))
        finding_ids = []
        for f in all_findings:
            cur.execute(
                """
                INSERT INTO findings (
                    contract_id, clause_type, risk_level, page, text_span,
                    reason, suggested_rewrite, template_clause_id, source, verified, status, created_at, analysis_evidence
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'open', NOW(), %s::jsonb) RETURNING id
                """,
                (
                    req.contract_id, f["clause_type"], f["risk_level"], f["page"], f["text_span"],
                    f["reason"], f.get("suggested_rewrite"), f.get("template_clause_id"),
                    f.get("source", "llm"), f.get("verified", True), json_dumps(f['analysis_evidence'])
                )
            )
            finding_ids.append(str(cur.fetchone()[0]))
        if cache_entries:
            cur.executemany(
                """
                INSERT INTO analysis_cache (contract_id, clause_type, input_hash, result, created_at)
                VALUES (%s, %s, %s, %s::jsonb, NOW())
                ON CONFLICT (contract_id, clause_type, input_hash) DO NOTHING
                """,
                cache_entries,
            )
        cur.execute(
            """
            UPDATE contracts
            SET status = 'analyzed', overall_risk_score = %s, analyzed_at = clock_timestamp(), analysis_context = %s::jsonb,
                updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond'),
                review_revision = review_revision + 1, analysis_ingested_fingerprint = NULL
            WHERE id = %s
            RETURNING (review_revision - 1)::text, review_revision::text
            """,
            (overall_score, json_dumps(context), req.contract_id)
        )
        before, after = cur.fetchone()
        cur.execute(
            "SELECT public.record_contract_evidence(%s::uuid, 'analysis_published', NULL, NULL, NULL, %s::bigint, %s::bigint, %s::jsonb, %s::jsonb)",
            (req.contract_id, before, after,
             json_dumps({'finding_ids': finding_ids, 'template_id': str(current.template_id)}),
             json_dumps({'before': 'processing', 'after': 'analyzed', 'analysis_revision': req.analysis_revision,
                         'ingestion_fingerprint': fingerprint, 'pdf_sha256': current.file_hash,
                         'template_version': str(published_template_version), 'prompt_version': PROMPT_VERSION,
                         'provider': provider, 'model': model, 'quality_policy': context['policy'], 'context': context,
                         'overall_risk_score': str(overall_score) if overall_score is not None else None, 'risk_band': risk_band})),
        )
    return response

def load_source_pages(inputs):
    with verified_upload(inputs.file_path, inputs.file_hash) as pdf:
        return extract_text_by_pages(pdf)


def ground_finding(category, candidate, chunks, benchmark, template_clause_id, required,
                   provider='not_recorded', kind='unclassified'):
    if candidate.get('status') == 'NOT_FOUND':
        return missing_benchmark_finding(category, template_clause_id, kind, provider) if required and benchmark else None
    matched, page, quote = verify_quote(candidate.get('text_span'), chunks, category)
    explanation = candidate.get('reason')
    if matched and supported_explanation(category, quote, explanation):
        reason = 'Model observation for human review: ' + explanation
    else:
        reason = 'The model observation could not be supported by its cited text. Check the original PDF.'
    return dict(clause_type=category, risk_level=None, page=page, text_span=quote, reason=reason,
                suggested_rewrite=None, source='llm', verified=matched, template_clause_id=template_clause_id,
                analysis_evidence=analysis_evidence(SOURCE_REVIEW, quote, page, chunks, provider, 'model_observation'))

def json_dumps(data: Any) -> str:
    import json
    return json.dumps(data)

