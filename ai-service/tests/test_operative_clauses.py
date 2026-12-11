import pytest
from app.services.clause_sections import source_sections, document_kind, source_anchor
from app.services.clause_analysis import benchmark_context, missing_benchmark_finding, analysis_evidence
from app.services.rules import RULES, iter_rule_findings
from app.services.scoring import calculate_grounded_risk_score


def screen(pages):
    sections = source_sections(pages)
    findings = [finding for category in RULES for finding in iter_rule_findings(category, sections)]
    for finding in findings:
        finding['analysis_evidence'] = analysis_evidence('CONFIRMED_FINDING', finding['text_span'], finding['page'],
                                                         sections, 'mock', 'operative_rule')
    return sections, findings


def test_nda_numbered_clauses_ignore_preamble_and_keep_policy_mismatch_unscored():
    pages = [(1, """Mutual Non-Disclosure Agreement
Effective date
14 March 2026
This test agreement includes confidential information for context.
1. Purpose
Each party may disclose confidential information to test the collaboration.
2. Confidential Information
Confidential Information means any document, including public-domain information
or independently developed work product.
3. Restrictions
The recipient shall not disclose information to advisers or regulators under any circumstances.
4. Competitive Activity
For seven years, neither party may sell any product similar to the other party's business.
5. Return or Destruction
Within 24 hours the recipient must delete all copies including backups and archives.
6. Survival
All confidentiality duties remain in effect indefinitely."""),
             (2, "Page 2\n8. Governing Law\nThis agreement is governed by the laws of India. Courts in Bengaluru, Karnataka, shall have jurisdiction.\nExecution\nSignature")]
    sections, findings = screen(pages)
    assert [section['clause_number'] for section in sections] == ['1', '2', '3', '4', '5', '6', '8']
    expected = {'2': 'MEDIUM', '3': 'MEDIUM', '4': 'HIGH', '5': 'MEDIUM', '6': 'LOW'}
    assert {f['analysis_evidence']['clause_number']: f['risk_level'] for f in findings} == expected
    assert all(f['page'] == 1 and any(f['text_span'] in section['text'] for section in sections) for f in findings)
    assert 'or independently developed work product.' in findings[0]['text_span']
    kind = document_kind(pages, sections)
    context, mismatch = benchmark_context(sections, {'text': 'This contract is governed by the laws of Delaware.'}, 'mock', kind)
    assert (context['contract_law'], context['contract_forum'], context['benchmark_law'], context['jurisdiction_status']) == ('India', 'Bengaluru', 'Delaware', 'mismatch')
    assert mismatch['page'] == 2 and mismatch['analysis_evidence']['clause_number'] == '8'
    assert missing_benchmark_finding('liability', 'a', kind, 'mock')['analysis_evidence']['status'] == 'NOT_FOUND'
    renewal = missing_benchmark_finding('auto_renewal', 'b', kind, 'mock')
    assert renewal['analysis_evidence']['status'] == 'NOT_APPLICABLE' and renewal['page'] is None
    assert calculate_grounded_risk_score(findings + [mismatch, renewal]) == (65, 'MEDIUM')
    assert calculate_grounded_risk_score([mismatch, renewal]) == (None, 'NOT_SCORED')


def test_vendor_services_risks_use_own_evidence_and_remain_distinct():
    sections, findings = screen([(1, """Vendor Services Agreement
1. Price
Customer shall pay invoices within ten calendar days.
2. Data Use
Vendor may sell Customer information for advertising purposes.
3. Deliverables
Supplier owns all deliverables generated while providing the services.
4. Liability
Vendor disclaims all liability for negligence and data breach.
5. Term
The contract automatically renews for successive twenty-four-month periods unless cancelled at least 180 days before renewal.
6. Disputes
Disputes shall be resolved in a jurisdiction designated by Vendor after a dispute arises.""")])
    by_category = {f['clause_type']: f for f in findings}
    assert set(by_category) == {'payment_terms','ip_ownership','confidentiality','liability','auto_renewal','governing_law'}
    assert 'interest' not in by_category['payment_terms']['reason']
    assert calculate_grounded_risk_score(findings) == (100, 'HIGH')


def test_defined_exceptions_and_unrelated_text_do_not_inflate_score():
    _, findings = screen([(1, """Mutual Confidentiality Agreement
1. Retention
The recipient shall delete all copies including backup copies, except records retained because required by law.
2. Confidentiality
The confidential information definition excludes public or independently developed materials.
3. Permitted Disclosure
The recipient shall not disclose information under any circumstances except when disclosure is required by law.
4. Activity
Neither party may disclose any Confidential Information to support a competing business.""")])
    assert not findings


def test_software_support_reports_safeguards_without_manufacturing_a_risk_score():
    from app.services.review_coverage import CHECKS, review_safeguard, review_score_state

    pages = [(1, """Technical Support Agreement
1. Service Scope
Provider offers maintenance updates and incident triage. Material scope changes require written agreement.
2. Fees
Client shall pay undisputed invoices within forty-five days. Price changes require advance written notice.
3. Service Levels
The provider targets 99.9% service availability. Critical incidents receive a response within two hours.
4. Confidentiality
Parties use confidential information only to fulfil the contract with need-to-know access and reasonable safeguards.
5. Intellectual Property
Each party retains its pre-existing intellectual property. Customer owns its supplied data.
6. Liability
Except for fraud and willful misconduct, each party's aggregate liability is capped at six months of fees."""),
             (2, """7. Exit
Either party may terminate for breach not cured within fourteen days after notice. Customer can export its data.
8. Governing Law
Indian law governs this Agreement. Courts in Bengaluru, Karnataka have jurisdiction.""")]
    sections, risks = screen(pages)
    assert risks == []
    assert document_kind(pages, sections) == 'software_support'
    reviewed = []
    observations = []
    for category in CHECKS:
        item, note = review_safeguard(category, sections, 'mock', None)
        reviewed.append(item)
        if note:
            observations.append(note)
    context, law = benchmark_context(sections, {'text': 'This agreement is governed by the laws of India.'}, 'mock', 'software_support')
    assert (context['jurisdiction_status'], context['contract_forum']) == ('match', 'Bengaluru')
    reviewed.append(law)
    assert {item['analysis_evidence']['clause_number'] for item in reviewed} == set('12345678')
    assert all(item['risk_level'] is None and item['analysis_evidence']['status'] == 'SATISFACTORY_REVIEW' for item in reviewed)
    assert len(observations) == 1 and observations[0]['analysis_evidence']['status'] == 'OBSERVATION'
    assert observations[0]['suggested_rewrite'] is None and observations[0]['text_span'] == reviewed[2]['text_span']
    score, band = calculate_grounded_risk_score(reviewed + observations)
    assert (score, band) == (None, 'NOT_SCORED')
    assert review_score_state(score, reviewed) == 'no_supported_risks'
    assert review_score_state(None, []) == 'insufficient_coverage'


def test_credit_terms_suppress_optional_note_and_explicit_disclaimer_prevents_a_positive_check():
    from app.services.review_coverage import review_safeguard

    clause = 'Provider targets 99.5% availability. Critical incidents receive an initial response within one hour.'
    sections = source_sections([(1, '1. Support\n' + clause + '\n2. Credits\nProvider shall apply service credits.')])
    checked, note = review_safeguard('service_levels', sections, 'mock', None)
    assert checked and note is None
    sections = source_sections([(2, '1. Support\nProvider will not target 99.5% availability. Critical incidents receive a response within one hour.')])
    assert review_safeguard('service_levels', sections, 'mock', None) == (None, None)
