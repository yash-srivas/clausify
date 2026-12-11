import re

# Each rule justifies only the risk language borne out by the same source passage.
RULES = {
    "liability": [
        ("HIGH", r"(?:liability\s+shall\s+be\s+unlimited|no\s+aggregate\s+cap|not be subject to any aggregate cap|uncapped damages)",
         "The excerpt expressly removes or omits an aggregate liability cap, exposing the liable party to potentially uncapped damages."),
        ("HIGH", r"(?:not (?:be )?liable|disclaims? (?:all |any )?liability|excludes? (?:all |any )?liability|no liability)[^.!?]{0,280}(?:negligence|security failures?|data breach(?:es)?)",
         "The excerpt excludes liability for specified conduct or security incidents. Review whether meaningful remedies remain."),
    ],
    "auto_renewal": [
        ("HIGH", r"automatically renews?[^.!?]{0,145}(?:successive[^.!?]{0,60}(?:years?|(?:twenty[- ]four|24)[- ]months?)|(?:90|120|180|365)\s+days?\s+before)",
         "The excerpt specifies extended automatic renewals or a lengthy notice window. Review the opt-out deadline and financial commitment."),
        ("MEDIUM", r"(?:automatically renews?|renews? automatically)",
         "The excerpt provides for automatic renewal. Confirm notice requirements and exit options."),
    ],
    "termination": [
        ("HIGH", r"(?:terminat\w*|suspend\w*)[^.!?]{0,80}(?:at any time|immediately)\s+without (?:cause|prior notice)",
         "The excerpt permits termination at any time without cause or prior notice as stated. Confirm reciprocal rights and transition protections."),
        ("HIGH", r"customer may not terminate[^.!?]{0,100}convenience",
         "The excerpt restricts Customer termination for convenience."),
    ],
    "payment_terms": [
        ("HIGH", r"(?:interest|late fees?)[^.!?]{0,90}(?:[2-9]|\d{2,})(?:[.,]\d+)?%\s*(?:per month|compounded daily)",
         "The excerpt sets a recurring late charge. Review its financial impact and applicable limits."),
        ("MEDIUM", r"\bnet[\s-]*(?:10|ten)\b|(?:payment|payable|remit|pay|invoice)[^.!?]{0,105}within\s+(?:ten\s*(?:\(\s*10\s*\))?|10)\s*(?:calendar|business)?\s*days",
         "The excerpt specifies a ten-day payment window. Compare it with the organization's payment policy and operational capacity."),
    ],
    "ip_ownership": [
        ("HIGH", r"(?:vendor|supplier|provider|contractor)\s+(?:(?:shall|will)\s+)?(?:owns?|own|retains?|shall retain)[^.!?]{0,140}(?:deliverables|work product|customer data)|(?:deliverables|work product)[^.!?]{0,100}(?:property of|owned by)\s+(?:the\s+)?(?:vendor|supplier|provider|contractor)|assigns?[^.!?]{0,70}to vendor all right",
         "The excerpt allocates ownership or title to the supplier. Confirm which deliverables are covered and what rights the Customer retains."),
    ],
    "data_protection": [
        ("HIGH", r"does not warrant compliance[^.!?]{0,60}(?:gdpr|privacy|data protection)|without end-to-end encryption",
         "The excerpt disclaims a privacy commitment or excludes a security safeguard. Confirm the specific obligation and any compensating protection."),
        ("HIGH", r"(?:breach|security incident)[^.!?]{0,120}within (?:ninety\s*(?:\(\s*90\s*\))?|90)\s+(?:business\s+)?days",
         "The excerpt allows a ninety-day period for a breach or security incident. Confirm the notice trigger and required response timeframe."),
    ],
    "confidentiality": [
        ("HIGH", r"(?:sell|monetiz\w*|advertis\w*)[^.!?]{0,120}(?:customer (?:data|information)|confidential information)|(?:customer (?:data|information)|confidential information)[^.!?]{0,120}(?:sell|sold|monetiz\w*|advertis\w*)",
         "The excerpt permits or describes commercial use of protected information. Verify permitted uses, transfer restrictions and consent."),
    ],
    "governing_law": [
        ("HIGH", r"(?:vendor|supplier|provider)[^.!?]{0,75}(?:designate|select|choose|determine)[^.!?]{0,100}(?:jurisdiction|venue|forum|governing law)|(?:jurisdiction|venue|forum|governing law)[^.!?]{0,80}(?:designated|selected|chosen|determined)\s+by\s+(?:the\s+)?(?:vendor|supplier|provider)",
         "The excerpt gives the supplier discretion over dispute forum or applicable law. Confirm when the choice is made and whether the Customer has a reciprocal right."),
    ],
    "confidentiality_scope": [
        ("MEDIUM", r"confidential information\s+(?:means|includes?|shall include)[^.!?]{0,420}\bincluding\b[^.!?]{0,125}(?:already public|public[- ]domain|independently developed)",
         "The definition expressly includes public or independently developed information. Review exclusions so ordinary use of that information is not restricted."),
    ],
    "disclosure_exceptions": [
        ("MEDIUM", r"(?:shall not|will not|must not|may not|prohibited from)\s+disclos\w*[^.!?]{0,350}(?:under any circumstances|without exception|including[^.!?]{0,125}(?:regulators?|advisers?|employees?))",
         "The excerpt restricts disclosure to expressly named recipients or applies an absolute restriction. Review need-to-know and legally required disclosure exceptions."),
    ],
    "non_compete": [
        ("HIGH", r"(?:neither party may|shall not|must not|may not|agrees not to)[^.!?]{0,130}\b(?:compete|work on|develop|sell|advise)\b[^.!?]{0,160}(?:similar|compet\w*|business|products?)",
         "The excerpt restricts competitive or similar business activity. Review scope, duration and business justification separately from confidentiality; enforceability was not assessed."),
    ],
    "destruction_retention": [
        ("MEDIUM", r"(?:must|shall|will)\s+(?:permanently\s+)?(?:erase|destroy|delete|purge)[^.!?]{0,180}(?:every|all)[^.!?]{0,170}(?:backups?|archives?|records retained|retention required)",
         "The excerpt requires destruction of copies that include backups, archives or retained records. Review the recorded deadline and carve-outs for operational and legal retention."),
    ],
    "confidentiality_duration": [
        ("LOW", r"(?:all confidentiality|confidentiality(?: and (?:use|non[- ]use))? (?:obligations|restrictions|duties))[^.!?]{0,145}(?:indefinitely|in perpetuity|forever)",
         "The excerpt applies an indefinite duration to confidentiality restrictions. Consider distinguishing ordinary information from material that qualifies as a trade secret."),
    ],
    "indemnity": [
        ("HIGH", r"(?:customer|buyer|client)\s+shall[^.!?]{0,70}indemnif\w*[^.!?]{0,90}(?:all|any)\s+(?:third[- ]party\s+)?claims",
         "The excerpt imposes a broad customer indemnity. Review the scope of claims, fault allocation and reciprocal protection."),
    ],
    "warranty": [
        ("MEDIUM", r"(?:services?|software|products?)\s+[^.!?]{0,95}(?:as[- ]is|as[- ]available)",
         "The excerpt supplies the services or product on an as-is or as-available basis. Confirm what performance assurances are provided elsewhere."),
    ],
}

def passages(text):
    """Yield intact extracted lines/sentences, retaining wrapped source whitespace."""
    pattern = r"(?<=[.!?])\s+(?=[A-Z0-9])|\n[ \t]*\n+|\n(?=[ \t]*\d{1,2}\.[ \t]+[A-Z])"
    for span in re.split(pattern, text):
        span = span.strip()
        if span:
            yield span

def evaluate_rules(clause_type, chunks):
    return next(iter(iter_rule_findings(clause_type, chunks)), None)


def iter_rule_findings(clause_type, chunks):
    candidates = [(chunk, span, re.sub(r"\s+", " ", span)) for chunk in chunks
                  for span in passages(chunk.get("text", ""))]
    seen = set()
    for severity, pattern, reason in RULES.get(clause_type, ()):
        for chunk, span, compact in candidates:
            identity = (chunk['page'], chunk.get('clause_number'))
            if identity in seen:
                continue
            match = re.search(pattern, compact, re.IGNORECASE)
            if not match:
                continue
            # Avoid turning a prohibition into a grant or a disclaimer.
            if clause_type in {"confidentiality", "governing_law"} and re.search(
                r"\b(?:shall not|must not|may not|prohibited from|does not permit)\b", compact, re.I
            ):
                continue
            if clause_type in {"disclosure_exceptions", "destruction_retention", "confidentiality_duration"} and re.search(
                r"\b(?:unless|except|excluding|other than|subject to)\b", compact, re.I
            ):
                continue
            seen.add(identity)
            yield {"clause_type": clause_type, "risk_level": severity, "page": chunk["page"],
                   "text_span": span, "reason": reason, "source": "rule"}
