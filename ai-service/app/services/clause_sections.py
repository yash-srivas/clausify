import re
from collections import Counter

# Numbered/labelled headings start an operative section; introductory matter is not a source anchor.
HEADING = re.compile(r"^(?:(?:section|clause|article)\s+(\d{1,3}(?:\.\d{1,3})*)[.)]?|"
                     r"(\d{1,3}(?:\.\d{1,3})+)[.)]?|(\d{1,3})[.)])\s+([A-Z][^\n]{2,110})$", re.I)
END_MATTER = re.compile(r"^(?:execution\b|signatures?\s*(?:[:\-]|$)|notice:\s*all parties|end of synthetic test agreement)", re.I)
PAGE_MARK = re.compile(r"^page\s+\d+(?:\s+of\s+\d+)?$", re.I)
INTRO_MARK = re.compile(r"\b(?:synthetic (?:test document|agreement)|not a real legal agreement|reference output)\b", re.I)
NDA_TITLE = re.compile(r"\b(?:non[- ]?disclosure|confidentiality)\s+agreement\b", re.I)
SUPPORT_TITLE = re.compile(r"\b(?:software|technical|application|system)\s+(?:support|maintenance)\b", re.I)


def source_sections(pages):
    def edge_lines(text):
        visible = [line.strip() for line in text.splitlines() if line.strip()]
        return set(visible[:3] + visible[-2:])

    lines = Counter(line for _, text in pages for line in edge_lines(text) if len(line) < 100)
    repeated = {line for line, count in lines.items() if count > 1}
    numbered = []
    unnumbered = []
    current = (None, None)
    for page, text in pages:
        visible = []
        active = []
        past_execution = False

        def flush():
            body = "\n".join(active).strip()
            if body:
                numbered.append(dict(page=page, clause_number=current[0], clause_title=current[1], text=body))
            active.clear()

        for raw in text.splitlines():
            line = raw.strip()
            if INTRO_MARK.search(line) or PAGE_MARK.fullmatch(line) or (line in repeated and line in edge_lines(text)):
                continue
            if END_MATTER.match(line):
                flush()
                past_execution = True
            if past_execution:
                continue
            visible.append(line)
            heading = HEADING.fullmatch(line)
            if heading and not re.search(r"[.!?;]$", heading[4]) and len(heading[4].split()) <= 11:
                flush()
                current = (heading[1] or heading[2] or heading[3], heading[4])
                continue
            if current[0]:
                active.append(line)
        flush()
        unnumbered.append(dict(page=page, clause_number=None, clause_title=None, text="\n".join(visible).strip()))
    return numbered or unnumbered


def document_kind(pages, sections):
    first_page = pages[0][1] if pages else ""
    head = "\n".join(first_page.splitlines()[:15])
    has_confidentiality = any(re.search(r"\b(?:confidential information|trade secrets)\b", s['text'], re.I) for s in sections)
    if NDA_TITLE.search(head) and has_confidentiality:
        return 'nda'
    if SUPPORT_TITLE.search(head) and any(re.search(r'\b(?:helpdesk|maintenance updates|incident (?:triage|response))\b', section['text'], re.I) for section in sections):
        return 'software_support'
    return 'unclassified'


def source_anchor(excerpt, page, sections):
    for section in sections:
        if section['page'] == page and excerpt and excerpt in section["text"]:
            return {"clause_number": section.get("clause_number"), "clause_title": section.get("clause_title")}
    return {"clause_number": None, "clause_title": None}
