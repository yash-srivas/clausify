import re


PROPOSALS = {
    "price_changes": ("contractual_replacement", "The provider shall not increase fees or change billing units during the current term without the customer's prior written agreement. A proposed renewal price change shall be notified in writing before the non-renewal deadline; the customer may decline renewal without penalty."),
    "auto_renewal": ("contractual_replacement", "This agreement expires at the end of the current term unless the parties affirmatively agree in writing to renew it. Neither party is obliged to accept a renewal."),
    "termination": ("draft_requires_values", "The provider may suspend services for an undisputed overdue amount only after written notice and expiry of [AGREE CURE PERIOD]. If the provider discontinues a material service, it shall refund prepaid charges for the unprovided period."),
    "data_commercialization": ("contractual_replacement", "The service provider shall use customer or client data and identifiable derivatives solely to perform and secure the services. It shall not sell, license, disclose, use for advertising or commercialize that data without a separate signed agreement specifying the permitted purpose and controls."),
    "security_incident": ("draft_requires_values", "The provider shall notify the customer promptly after becoming aware of a security incident affecting customer data and in any event within [AGREE NOTIFICATION PERIOD]. It shall share information reasonably available about the incident and cooperate with containment and remediation."),
    "subprocessors": ("contractual_replacement", "The service provider shall notify the customer in advance of any proposed material subcontractor or new processing country and obtain prior written agreement. It shall impose equivalent confidentiality and security duties on approved subcontractors and remain responsible for their performance."),
    "liability": ("draft_requires_values", "Each party's aggregate liability under this agreement shall be limited to [AGREE CAP AND MEASUREMENT PERIOD]. The cap shall not apply to fraud, wilful misconduct or liabilities that cannot lawfully be limited. The parties shall separately specify [AGREE DATA, CONFIDENTIALITY AND INDEMNITY CARVE-OUTS]."),
    "advance_payment": ("draft_requires_values", "The buyer shall pay [AGREE ADVANCE] against delivery of an advance-payment guarantee for the unearned advance. The balance shall become payable in the agreed instalments on documented delivery, commissioning and written acceptance."),
    "delay": ("draft_requires_values", "The supplier shall deliver by the dates in the agreed schedule, promptly notify the buyer of threatened delays and submit a recovery plan. The buyer may terminate the affected order if delay exceeds [AGREE LONGSTOP], with a refund for undelivered equipment."),
    "risk_transfer": ("contractual_replacement", "The supplier shall bear loss or damage in supplier-arranged transit until delivery and inspection at the buyer's designated site. Transfer of title shall follow the payment and delivery milestones stipulated elsewhere in this agreement."),
    "deemed_acceptance": ("contractual_replacement", "Acceptance requires completion of installation and commissioning, passing the agreed tests and written confirmation from the buyer. Delivery, preliminary use and silence do not constitute acceptance. The buyer may reject nonconforming equipment and require correction and retesting."),
    "warranty": ("draft_requires_values", "The supplier warrants that the installed equipment and commissioning work meet the agreed specifications for [AGREE WARRANTY PERIOD] after written acceptance. The supplier shall promptly repair or replace nonconforming work and refund the price of affected equipment if correction is impracticable."),
    "subcontractor_safety": ("contractual_replacement", "The supplier shall use qualified personnel and obtain the buyer's written approval before subcontracting safety-critical activities. The supplier remains responsible for its subcontractors' acts and omissions."),
    "ip_ownership": ("contractual_replacement", "Upon payment, the consultant shall assign to the client all rights in the bespoke deliverables and provide the associated source materials and documentation. The consultant retains separately identified pre-existing materials and grants the client a perpetual, irrevocable licence to use those materials as embedded in the deliverables."),
    "non_compete": ("contractual_replacement", "Neither party's independent business activities are restricted by this agreement. Each party remains bound by the confidentiality and permitted-use obligations expressly set out herein."),
    "audit_rights": ("contractual_replacement", "The consultant shall provide reasonable evidence of its security controls, subcontractors, processing locations and material incidents upon reasonable notice. Where disclosure is restricted, it shall explain the restriction and offer a reasonably equivalent means of assurance."),
}


def proposal_for(category, compatible):
    return PROPOSALS.get(category, ('none', None)) if compatible else ('none', None)


def extracted_profile(pages):
    """Capture explicitly labelled cover fields as candidates with source locations."""
    if not pages:
        return {}
    page, text = pages[0]
    result = {}
    for label in ('Party A', 'Party B', 'Effective date', 'Document reference'):
        match = re.search(r'^' + label + r'[ \t]*\n([^\n]{3,180})', text, re.I | re.M)
        if match:
            result[label.lower().replace(' ', '_')] = {'text': match[1].strip(), 'page': str(page)}
    for number, body in pages:
        match = re.search(r'(?im)^(?:the )?(?:total contract price|annual subscription fee|monthly fee) is [^\n.]{5,140}', body)
        if match:
            result['commercial_terms'] = {'text': match[0].strip(), 'page': str(number)}
            break
    return result
