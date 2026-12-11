import re
from .clause_analysis import OBSERVATION, SATISFACTORY, analysis_evidence

# These checks report specific safeguards in the cited section. The presence of a safeguard
# does not establish compliance or rule out other risks in the document.
CHECKS = {
    'service_scope': (
        (r'\b(?:support|maintenance|helpdesk|incident triage)\b', r'\b(?:scope|services?)\s+changes?\s+(?:shall\s+)?require\w*\s+written agreement\b'),
        'The section lists support services and requires written agreement for scope changes. Verify that any referenced service schedule is included.',
    ),
    'payment_terms': (
        (r'\bundisputed invoices?\b.{0,90}\bwithin\b', r'\b(?:fee|price) changes?\b.{0,90}\bwritten notice\b'),
        'The section sets a payment window for undisputed invoices and requires written notice for fee changes.',
    ),
    'service_levels': (
        (r'\b\d+(?:\.\d+)?\s*%\s+(?:\w+\s+){0,5}(?:availability|uptime)\b',
         r'\b(?:critical|priority|severity)\b.{0,110}\bresponse\b.{0,40}\bwithin\b'),
        'The section specifies a measurable availability level and a response deadline for priority incidents. The availability language should be checked to distinguish a target from a binding commitment.',
    ),
    'confidentiality': (
        (r'\bconfidential (?:information|data)\b.{0,100}\bonly\s+to\b', r'\bneed[- ]to[- ]know\b', r'\bsafeguards\b'),
        'The section limits use to the agreement, limits access to need-to-know personnel, and provides for safeguards. Verify any incident-notice deadlines needed for this engagement.',
    ),
    'ip_ownership': (
        (r'\b(?:each|both)\s+part(?:y|ies)\s+retains?\b.{0,75}\bpre[- ]existing intellectual property\b',
         r'\b(?:customer|client)\s+(?:owns?|retains?)\b.{0,55}\b(?:data|materials)\b'),
        'The section preserves pre-existing IP and records customer rights to supplied data. Rights to newly created deliverables depend on the language of the grant.',
    ),
    'liability': (
        (r'\b(?:each|either)\s+party.s\s+aggregate liability\s+is\s+(?:capped|limited)\b',
         r'\bexcept for\b.{0,135}\b(?:fraud|willful misconduct|wilful misconduct)\b'),
        'The section specifies a mutual aggregate cap and states exceptions. Review whether the cap and carve-outs fit the actual exposure.',
    ),
    'termination': (
        (r'\b(?:either|each)\s+party\s+may\s+terminate\b.{0,90}\b(?:breach|cause)\b',
         r'\b(?:cure[ds]?|remed(?:y|ied))\b.{0,90}\b(?:days?|notice)\b', r'\b(?:export|return)\b.{0,55}\bdata\b'),
        'The section provides bilateral termination for breach with a cure period and provides for data return or export.',
    ),
}

SUPPORT_BENCHMARK_TOPICS = {'service_scope', 'payment_terms', 'service_levels', 'confidentiality', 'ip_ownership', 'liability', 'termination', 'governing_law'}
CREDITS = re.compile(r'\b(?:service credits?|availability credits?|sla credits?|fee credits?)\b', re.I)
EXPLICIT_DISCLAIMER = re.compile(r'\b(?:no obligation|not (?:required|obliged|committed))\s+to\b|'
                              r'\b(?:will|shall|does)\s+not\s+(?:target|maintain|provide|apply|honou?r)\b', re.I)


def evidence_item(category, state, section, provider, reason, template_id=None, method='operative_safeguard'):
    return dict(clause_type=category, risk_level=None, page=section['page'], text_span=section['text'], reason=reason,
                source='rule', verified=True, suggested_rewrite=None, template_clause_id=template_id,
                analysis_evidence=analysis_evidence(state, section['text'], section['page'], [section], provider, method))


def review_safeguard(category, sections, provider, template_id):
    if category not in CHECKS:
        return None, None
    phrases, reason = CHECKS[category]
    for section in sections:
        compact = re.sub(r'\s+', ' ', section["text"])
        if not EXPLICIT_DISCLAIMER.search(compact) and all(re.search(phrase, compact, re.I) for phrase in phrases):
            reviewed = evidence_item(category, SATISFACTORY, section, provider, reason, template_id)
            observation = None
            if category == 'service_levels' and not any(CREDITS.search(item['text']) for item in sections):
                observation = evidence_item(category, OBSERVATION, section, provider,
                    'No service-credit mechanism was identified in the supplied text. Check any referenced service schedule or related agreement before deciding whether to add one.',
                    template_id, 'coverage_observation')
            return reviewed, observation
    return None, None


def review_score_state(score, items):
    if score is not None:
        return 'scored'
    if any(item['analysis_evidence']['status'] == SATISFACTORY for item in items):
        return 'no_supported_risks'
    return 'insufficient_coverage'
