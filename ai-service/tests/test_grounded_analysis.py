import pytest
from app.routers.analyze import ground_finding
from app.services.llm import MockLLM
from app.services.rules import evaluate_rules


@pytest.mark.parametrize('category,quote,severity', [
    ('liability', 'The supplier shall not be liable for negligence or data breaches.', 'HIGH'),
    ('ip_ownership', 'Vendor owns the deliverables and grants Customer a limited license.', 'HIGH'),
    ('confidentiality', 'Vendor may use, sell or transfer Customer information for advertising.', 'HIGH'),
    ('governing_law', 'Vendor may designate the jurisdiction after a dispute arises.', 'HIGH'),
    ('payment_terms', 'All invoices are payable within ten (10) calendar days.', 'MEDIUM'),
])
def test_rule_uses_the_supporting_passage(category, quote, severity):
    finding = evaluate_rules(category, [{'page': 4, 'text': 'Contract cover. ' + quote}])
    assert (finding['page'], finding['text_span'], finding['risk_level']) == (4, quote, severity)
    if category == 'payment_terms':
        assert 'interest' not in finding['reason']


@pytest.mark.parametrize('category,quote,reason', [
    ('data_protection', 'CONFIDENTIAL DATA PROTECTION AGREEMENT', 'The vendor warrants compliance.'),
    ('data_protection', 'Either party may terminate the agreement with thirty days of notice.', 'Includes breach notification.'),
    ('ip_ownership', 'Vendor owns the deliverables and licenses them to Customer.', 'Customer retains ownership.'),
    ('payment_terms', 'All undisputed invoices are due within ten days.', 'Net 30 and interest are standard.'),
])
def test_missing_support_is_a_warning_and_placeholder_is_not_proposed(category, quote, reason):
    candidate = {'status': 'FOUND', 'risk_level': 'LOW', 'text_span': quote,
                 'reason': reason, 'suggested_rewrite': 'Standard benchmark clause recommended'}
    result = ground_finding(category, candidate, [{'page': 2, 'text': quote}], '', None, False)
    assert result['risk_level'] is None and result['analysis_evidence']['status'] == 'SOURCE_REVIEW_REQUIRED'
    if category == 'data_protection':
        assert not result['verified'] and result['text_span'] == '' and result['page'] is None
    assert result['suggested_rewrite'] is None and result['reason'] != reason


def test_mock_reports_actual_mode_and_does_not_treat_headers_as_clauses():
    mock = MockLLM()
    assert mock.provider == 'mock'
    assert mock.generate_analysis('data_protection', '', '', [{'page': 1, 'text': 'DATA PROTECTION AGREEMENT'}]) == {'status': 'NOT_FOUND'}


def test_permissions_to_sell_are_distinguished_from_restrictions():
    restriction = 'Vendor shall not sell or transfer any Customer information for advertising.'
    assert evaluate_rules('confidentiality', [{'page': 1, 'text': restriction}]) is None
