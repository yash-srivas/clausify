import re
from .clause_analysis import CONFIRMED, OBSERVATION, SATISFACTORY, analysis_evidence, missing_benchmark_finding
from .proposal_quality import proposal_for

RELATIONSHIPS = (
    ('price_changes','payment_terms','The fee and billing terms share this section. The red flag concerns the power to change prices; payment timing is a separate check.'),
    ('risk_transfer','transit_insurance','Transport risk allocation and insurance are distinct. A supplier-selected carrier does not prevent loss from being allocated to the buyer before delivery.'),
    ('deemed_acceptance','testing','Testing may be specified, but deemed acceptance can take effect before the tests. The testing check adds no separate scored risk.'),
    ('ip_ownership','background_license','The paid-for bespoke deliverables and any licence of pre-existing IP are distinct. The revocable licence in the cited clause limits use of the bespoke work.'),
    ('data_commercialization','data_ownership','A clause that preserves customer ownership does not itself prohibit a separate contractual grant of commercial data use. No priority rule was established.'),
    ('data_commercialization','confidentiality','Confidentiality safeguards and an affirmative commercial-use grant coexist. Review which term governs disclosure and secondary use.'),
    ('data_commercialization','destruction_retention','Contractual export and deletion rights coexist with a commercial-use grant that continues after termination. Confirm which data and purposes each term governs.'),
)


def bind_relationships(findings):
    by_category = {f['clause_type']: f for f in findings if f['page']}
    for risk, related, explanation in RELATIONSHIPS:
        a, b = by_category.get(risk), by_category.get(related)
        if not a or not a['risk_level'] or not b:
            continue
        for item, other in ((a, b), (b, a)):
            evidence = item['analysis_evidence']
            evidence.setdefault('related_checks', []).append({
                'category': other['clause_type'],
                'clause_number': other['analysis_evidence']['clause_number'],
                'page': str(other['page']), 'reason': explanation,
            })


def grouped_sections(sections):
    """Group consecutive pieces of the same numbered clause and retain each page's text."""
    groups = []
    for s in sections:
        if (groups and s['clause_number'] is not None and s['clause_number'] == groups[-1][0]['clause_number']
                and (s['clause_title'] == groups[-1][-1]['clause_title'] or re.search(r'\bcontinued\b|\bpart [b-z]\b', s['clause_title'] or '', re.I))):
            groups[-1].append(s)
        else:
            groups.append([s])
    return groups


def matches(patterns, text):
    return bool(patterns) and all(re.search(pattern, text, re.I) for pattern in patterns)


def evaluate_item(item, groups, provider, compatible):
    comparison = item['comparison']
    candidates = [group for group in groups if any(re.search(comparison['selector'], s['clause_title'] or '', re.I) for s in group)]
    flag = comparison.get('flag')
    note = comparison.get('observation')
    ranked = []
    for group in candidates:
        operative = re.sub(r'\s+', ' ', '\n'.join(piece['text'] for piece in group))
        if flag and matches(flag['when'], operative):
            ranked.append((3, group, CONFIRMED, flag['reason'], flag['severity']))
        elif note and matches(note['when'], operative):
            ranked.append((2, group, OBSERVATION, note['reason'], None))
        elif matches(comparison.get('safe'), operative):
            matched = [re.search(pattern, operative, re.I).group(0) for pattern in comparison['safe']]
            explicit = '; '.join(dict.fromkeys(value[:85] for value in matched))
            terms = re.findall(r'\b\d+(?:\.\d+)?\s*(?:calendar |business )?(?:days?|hours?|months?|percent|%)', operative, re.I)
            qualifying = ' Recorded parameters: ' + '; '.join(dict.fromkeys(terms)) + '.' if terms else ''
            ranked.append((1, group, SATISFACTORY, comparison.get('safe_reason') or f'Matched safeguards: {explicit}.{qualifying} Review the cited qualifications.', None))
        else:
            ranked.append((0, group, OBSERVATION, f'The cited {group[0]["clause_title"] or "clause"} addresses {item.get("title", item["clause_type"])} only in part. Check against this benchmark: {item["text"]}', None))
    if not ranked:
        return missing_benchmark_finding(item['clause_type'], item['id'], 'unclassified', provider) if item['is_required'] else None

    _, group, state, reason, severity = max(ranked, key=lambda candidate: candidate[0])
    first = group[0]
    evidence = analysis_evidence(state, first['text'], first['page'], group, provider, 'structured_playbook')
    evidence['benchmark_version'] = str(item['version'])
    disposition, proposal = proposal_for(item['clause_type'], compatible) if state == CONFIRMED else ('none', None)
    evidence['proposal_kind'] = disposition
    if state == CONFIRMED and compatible and not proposal:
        evidence.update(proposal_kind='guidance_only', negotiation_guidance=item['text'])
    if len(group) > 1:
        evidence['source_segments'] = [{'page': str(piece['page']), 'text': piece['text']} for piece in group]
    return dict(clause_type=item['clause_type'], risk_level=severity, page=first['page'], text_span=first['text'],
                reason=reason, source='rule', verified=True, template_clause_id=item['id'],
                suggested_rewrite=proposal, analysis_evidence=evidence)


def structured_screen(book, pages, sections, provider, context):
    profile = book['profile']
    cover = ' '.join(pages[0][1].splitlines()[:23]) if pages else ''
    context['benchmark_scope'] = 'matching_document' if re.search(profile['recognize'], cover, re.I) else 'profile_review_required'
    compatible = context['benchmark_scope'] == 'matching_document' and context['jurisdiction_status'] == 'match'
    groups = grouped_sections(sections)
    findings = []
    for item in book['items']:
        result = evaluate_item(item, groups, provider, compatible)
        if result:
            findings.append(result)
        for additional in item['comparison'].get('additional', []):
            title = additional['selector']
            supplement = dict(item, is_required=False, comparison=additional,
                              clause_type={'records': 'record_retention', 'survival': 'survival', 'payment disputes': 'invoice_disputes'}.get(title, item['clause_type']))
            covered = evaluate_item(supplement, groups, provider, compatible)
            if covered:
                findings.append(covered)
    bind_relationships(findings)
    return findings
