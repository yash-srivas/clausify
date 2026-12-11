import re
from .clause_sections import source_anchor
from .verifier import normalize_for_matching

POLICY = "operative-clauses.v3"
CONFIRMED = "CONFIRMED_FINDING"
SATISFACTORY = "SATISFACTORY_REVIEW"
OBSERVATION = "OBSERVATION"
SOURCE_REVIEW = "SOURCE_REVIEW_REQUIRED"
NOT_FOUND = "NOT_FOUND"
NOT_APPLICABLE = "NOT_APPLICABLE"
# Only recognized, explicit choices are compared. Broader localization needs structured benchmark metadata.
PLACES = r"India|Delaware|England and Wales|Singapore|New York|California|Ontario"
LAW = re.compile(r"\b(?:governed(?: exclusively)? by|under|governing law(?: shall be| is)?)\s+(?:(?:the\s+)?laws?\s+of\s+)?(Indian|" + PLACES + r")\b", re.I)
LAW_SUBJECT = re.compile(r"\b(Indian|" + PLACES + r")\s+law\s+(?:shall\s+)?(?:governs?|appl(?:y|ies))\b", re.I)
FORUM = re.compile(r"\bcourts\s+(?:in|of)\s+([A-Z][\w -]{1,45}?)(?=\s*(?:,|\.|\bshall\b|\bwill\b))", re.I)


def analysis_evidence(status, excerpt, page, sections, provider, method):
    return {
        "status": status,
        **source_anchor(excerpt, page, sections),
        "confidence": "exact_text_match" if excerpt and page else "no_source",
        "provider": provider,
        "method": method,
    }


def missing_benchmark_finding(category, benchmark_id, kind, provider):
    out_of_scope = kind == 'nda' and category in {'auto_renewal', 'payment_terms', 'warranty'}
    status = NOT_APPLICABLE if out_of_scope else NOT_FOUND
    reason = ("This service benchmark topic appears outside the scope of this NDA. Confirm the selected benchmark applies."
              if out_of_scope else
              "No supporting clause was identified for this benchmark item. Confirm its applicability and check the full document.")
    return dict(clause_type=category, risk_level=None, page=None, text_span='', reason=reason,
                suggested_rewrite=None, source='rule', verified=False, template_clause_id=benchmark_id,
                analysis_evidence=analysis_evidence(status, '', None, [], provider, "coverage_check"))


def benchmark_context(sections, benchmark, provider, kind):
    def jurisdiction(text):
        normalized = normalize_for_matching(text)
        match = LAW.search(normalized) or LAW_SUBJECT.search(normalized)
        if not match:
            return None
        place = 'india' if match[1] == 'indian' else match[1]
        return next(name for name in PLACES.split('|') if name.casefold() == place.casefold())

    # Compare only law choices discovered in the operative text and in the selected benchmark text.
    source = next((section for section in sections if jurisdiction(section['text'])), None)
    court = FORUM.search(re.sub(r"\s+", " ", source["text"])) if source else None
    observed = jurisdiction(source['text']) if source else None
    expected = jurisdiction((benchmark or {}).get('text', ''))
    state = "not_established"
    if observed and expected:
        state = "match" if observed.casefold() == expected.casefold() else "mismatch"
    context = dict(document_kind=kind, provider=provider, policy=POLICY, contract_law=observed,
                   contract_forum=court[1] if court else None, benchmark_law=expected, jurisdiction_status=state)
    if not source:
        return context, None
    if state == 'match':
        return context, dict(clause_type='governing_law', risk_level=None, page=source['page'], text_span=source['text'],
                             reason='The stated governing law matches the benchmark. Check the designated forum and mandatory-law qualifications separately.',
                             suggested_rewrite=None, source='rule', verified=True, template_clause_id=(benchmark or {}).get('id'),
                             analysis_evidence=analysis_evidence(SATISFACTORY, source['text'], source['page'], sections, provider, 'benchmark_comparison'))
    reason = (f"The contract selects {observed}; the selected benchmark specifies {expected}. Confirm that the benchmark is appropriate. "
              "The difference is a policy compatibility question." if state == "mismatch" else
              f"The contract selects {observed}; an explicit governing-law choice could not be established from the selected benchmark.")
    evidence = analysis_evidence(SOURCE_REVIEW, source["text"], source["page"], sections, provider, "benchmark_compatibility")
    return context, dict(clause_type="benchmark_jurisdiction", risk_level=None, page=source["page"],
                         text_span=source["text"], reason=reason, suggested_rewrite=None, source="rule",
                         template_clause_id=(benchmark or {}).get("id"), verified=True, analysis_evidence=evidence)
