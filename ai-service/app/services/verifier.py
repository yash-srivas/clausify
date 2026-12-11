import re

CHARACTERS = str.maketrans("‘’‚‛′\u0060“”„‟″–—―", "''''''\"\"\"\"\"---")
ANCHORS = {
    "liability": r"\bliabilit\w*|\bliable\b|\bdamages?\b",
    "indemnity": r"indemnif\w*|hold harmless",
    "termination": r"terminat\w*",
    "auto_renewal": r"renew\w*",
    "data_protection": r"encryption|privacy|safeguards|personal data|data protection|security (?:incident|breach|measures)",
    "ip_ownership": r"intellectual property|deliverables|work product|copyright",
    "payment_terms": r"invoice|payments?|payable|late fee",
    "confidentiality": r"confidential|customer (?:data|information)|trade secrets",
    "governing_law": r"governing law|jurisdiction|venue|laws of|forum",
    "warranty": r"warrant\w*|as[- ]is",
}
OPERATIVE = re.compile(r"\b(?:shall|must|may|will|owns?|agrees?|retains?|disclaims?|is|are|holds?|vests?|grants?|includes?|means|due|liable|remain|permits?|allows?|requires?)\b", re.I)

def normalized_with_offsets(text):
    chars, offsets = [], []
    for index, raw in enumerate(text):
        if raw.isspace():
            if chars and chars[-1] != " ":
                chars.append(" ")
                offsets.append(index)
            continue
        for char in raw.translate(CHARACTERS).lower():
            chars.append(char)
            offsets.append(index)
    if chars and chars[-1] == " ":
        chars.pop()
        offsets.pop()
    return "".join(chars), offsets

def normalize_for_matching(text):
    return normalized_with_offsets(text or "")[0]

def relevant_clause(quote, category):
    return (len(quote.split()) >= 6 and OPERATIVE.search(quote) and
            re.search(ANCHORS[category], quote, re.IGNORECASE))

def verify_quote(text_span, retrieved_chunks, category=None):
    """Return verbatim extracted source; normalize typography/whitespace only for lookup."""
    if not isinstance(text_span, str) or len(text_span) > 18000:
        return False, None, ""
    query = normalize_for_matching(text_span)
    if not query or (category in ANCHORS and not relevant_clause(query, category)):
        return False, None, ""
    for chunk in retrieved_chunks:
        source = chunk.get("text", "")
        page = chunk.get("page")
        norm, offsets = normalized_with_offsets(source)
        match = re.search(r"(?<!\w)" + re.escape(query) + r"(?!\w)", norm)
        if match and page:
            return True, page, source[offsets[match.start()]:offsets[match.end() - 1] + 1]
    return False, None, ""

def supported_explanation(category, quote, explanation):
    if not isinstance(explanation, str) or not explanation.strip() or len(explanation) > 12000:
        return False
    if re.search(r"\b(?:fully compliant|(?:gdpr|ccpa|hipaa) compliant|legally enforceable|usurious)\b", explanation, re.I):
        return False
    if category == "payment_terms":
        if re.search(r"\b(?:interest|late fee)\b", explanation, re.I) and not re.search(r"\b(?:interest|late fee)\b", quote, re.I):
            return False
        if re.search(r"\b(?:net[- ]?30|thirty|30)\b", explanation, re.I) and not re.search(r"\b(?:net[- ]?30|thirty|30)\b", quote, re.I):
            return False
    if category == "ip_ownership" and re.search(r"\bcustomer\s+(?:retains?|owns?|shall own)\b", explanation, re.I):
        if re.search(r"\b(?:vendor|supplier|provider)\s+(?:owns?|shall own|retains?)\b", quote, re.I):
            return False
    return True

def meaningful_rewrite(value):
    if not isinstance(value, str):
        return None
    if not 16 <= len(value.strip()) <= 16000 or not OPERATIVE.search(value):
        return None
    if re.match(r"^(?:standard benchmark clause recommended|no meaningful replacement|n/a)\b", value.strip(), re.I):
        return None
    return value
