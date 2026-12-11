import json
import re
from pathlib import Path

import pytest

from app.services.structured_playbooks import grouped_sections, structured_screen
from app.services.clause_sections import source_sections
from app.services.scoring import calculate_grounded_risk_score
from app.services.scoring import grounded_score_details
from app.services.proposal_quality import proposal_for

CATALOG = json.loads((Path(__file__).resolve().parents[2] / 'db' / 'playbooks.json').read_text(encoding='utf-8'))


@pytest.mark.parametrize('book,count', list(zip(CATALOG, (15, 15, 15, 16))))
def test_catalog_has_complete_non_duplicate_versioned_policy_items(book, count):
    assert book['version'] == 1 and book['jurisdiction'] == 'India'
    assert len({item['category'] for item in book['items']}) == count
    for item in book['items']:
        assert len(item['standard']) > 85
        assert item['guidance']
        re.compile(item['selector'])
        for pattern in item['safe'] + ((item.get('flag') or {}).get('when', [])):
            re.compile(pattern)


def dataset(book):
    return {'profile': book, 'items': [{**item, 'id': item['category'], 'text': item['standard'],
             'clause_type': item['category'], 'is_required': item['required'], 'comparison': item, 'version': book['version']}
            for item in book['items']]}


def test_two_distinct_page_anchors_and_only_selected_playbook_proposes_text():
    source = [(2, 'Analytics Consulting and Transition Agreement\n'
              '8. Intellectual Property (Part A)\nClient commissions bespoke software at the development price.'),
              (3, '8. Intellectual Property (Part B - continued)\nIt remains the sole property of Consultant. Client holds a revocable license.')]
    context = {'jurisdiction_status': 'match'}
    doc = dataset(CATALOG[3])
    result = structured_screen(doc, source, source_sections(source), 'mock', context)
    ip = next(item for item in result if item['clause_type'] == 'ip_ownership')
    assert ip['risk_level'] == 'HIGH'
    assert ip['analysis_evidence']['source_segments'] == [
        {'page': '2', 'text': 'Client commissions bespoke software at the development price.'},
        {'page': '3', 'text': 'It remains the sole property of Consultant. Client holds a revocable license.'}]
    assert ip['analysis_evidence']['proposal_kind'] == 'contractual_replacement'
    assert 'shall assign' in ip['suggested_rewrite']
    mismatch = structured_screen(doc, source, source_sections(source), 'mock', {'jurisdiction_status': 'mismatch'})
    assert not any(item['suggested_rewrite'] for item in mismatch)
    assert any(item['analysis_evidence']['status'] == 'NOT_FOUND' and item['risk_level'] is None for item in result)


def test_balanced_renewal_stays_unscored_and_different_repeated_headings_remain_separate():
    pages = [(1, 'Facility Maintenance Agreement\n9. Renewal\nRenewal requires affirmative written agreement. It does not renew automatically.'),
             (2, '9. Regional Appendix\nThe schedule is attached.')]
    sections = source_sections(pages)
    assert len(grouped_sections(sections)) == 2
    result = structured_screen(dataset(CATALOG[2]), pages, sections, 'mock', {'jurisdiction_status': 'match'})
    renewal = next(item for item in result if item['clause_type'] == 'auto_renewal')
    assert renewal['analysis_evidence']['status'] == 'SATISFACTORY_REVIEW'
    assert calculate_grounded_risk_score(result) == (None, 'NOT_SCORED')


def test_raw_score_excludes_unscored_and_overlapping_category_duplicates():
    risks = [dict(clause_type=category, risk_level=level, analysis_evidence={'status': 'CONFIRMED_FINDING'})
             for category, level in [('liability', 'HIGH'), ('liability', 'MEDIUM'), ('privacy', 'HIGH'), ('term', 'HIGH')]]
    risks.append(dict(clause_type='review', risk_level=None, analysis_evidence={'status': 'OBSERVATION'}))
    score = grounded_score_details(risks)
    assert score['raw_points'] == '135' and score['capped']
    assert len(score['contributions']) == 3 and calculate_grounded_risk_score(risks) == (100, 'HIGH')


def test_replacement_classifies_negotiated_values_explicitly():
    assert proposal_for('liability', True)[0] == 'draft_requires_values'
    assert '[AGREE CAP' in proposal_for('liability', True)[1]
    assert proposal_for('ip_ownership', True)[0] == 'contractual_replacement'
    assert proposal_for('liability', False) == ('none', None)
