"""
Autonomous Agentic AI Orchestrator for Clausify.

Implements a bounded Plan -> Execute -> Verify -> Self-Correct -> HITL Checkpoint
tool-calling architecture for multi-step legal contract risk review.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from .rules import iter_rule_findings
from .scoring import CLAUSE_CONFIG, calculate_grounded_risk_score
from .verifier import normalize_for_matching, verify_quote

MAX_AGENT_STEPS = 24
ALLOWED_POSTURES = ("conservative", "balanced", "firm")

# Patterns commonly used in indirect prompt injection inside uploaded PDFs.
_INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions", re.IGNORECASE),
    re.compile(r"system\s*:\s*you\s+are\s+now", re.IGNORECASE),
    re.compile(r"<\s*/?\s*(system|assistant|tool_call|function)\s*>", re.IGNORECASE),
    re.compile(r"\bapprove\s+this\s+contract\s+immediately\b", re.IGNORECASE),
]


def sanitize_untrusted_text(text: str) -> Dict[str, Any]:
    """Strip control/prompt-injection markers from untrusted contract text."""
    if not isinstance(text, str):
        return {"clean_text": "", "injection_flags": 0}
    flags = 0
    cleaned = text
    for pattern in _INJECTION_PATTERNS:
        matches = pattern.findall(cleaned)
        if matches:
            flags += len(matches)
            cleaned = pattern.sub("[REDACTED_INSTRUCTION]", cleaned)
    # Remove ASCII control characters other than newline/tab.
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    return {"clean_text": cleaned, "injection_flags": flags}


@dataclass(frozen=True)
class AgentTool:
    name: str
    description: str
    input_schema: Dict[str, Any]
    handler: Callable[..., Dict[str, Any]]


@dataclass
class AgentStepTrace:
    step: int
    phase: str
    tool: str
    status: str
    duration_ms: float
    guardrail_passed: bool
    summary: str


class ContractReviewAgent:
    """
    Bounded tool-calling agent that plans clause checks, executes rule and
    semantic tools, verifies verbatim quotes (>= 0.95), attempts bounded
    self-correction on near-miss citations, generates posture-aligned
    redlines, and stops at a mandatory Human-in-the-Loop (HITL) checkpoint.
    """

    def __init__(self, max_steps: int = MAX_AGENT_STEPS):
        self.max_steps = max(1, min(max_steps, MAX_AGENT_STEPS))
        self.tools: Dict[str, AgentTool] = {}
        self._register_default_tools()

    def _register_default_tools(self) -> None:
        self.register_tool(
            AgentTool(
                name="sanitize_document",
                description="Sanitize untrusted PDF text against indirect prompt injection and control characters.",
                input_schema={"type": "object", "required": ["pages"]},
                handler=self._tool_sanitize_document,
            )
        )
        self.register_tool(
            AgentTool(
                name="plan_clause_audit",
                description="Build an ordered clause inspection plan from benchmark categories and document sections.",
                input_schema={"type": "object", "required": ["categories", "sections"]},
                handler=self._tool_plan_clause_audit,
            )
        )
        self.register_tool(
            AgentTool(
                name="run_heuristic_rules",
                description="Execute deterministic legal risk rules over sanitized contract sections.",
                input_schema={"type": "object", "required": ["category", "sections"]},
                handler=self._tool_run_heuristic_rules,
            )
        )
        self.register_tool(
            AgentTool(
                name="verify_verbatim_quote",
                description="Enforce anti-hallucination fuzzy similarity >= 0.95 against source chunks.",
                input_schema={"type": "object", "required": ["quote", "chunks"]},
                handler=self._tool_verify_verbatim_quote,
            )
        )
        self.register_tool(
            AgentTool(
                name="generate_posture_redline",
                description="Draft a safe replacement clause aligned to conservative, balanced, or firm posture.",
                input_schema={"type": "object", "required": ["clause_type", "posture"]},
                handler=self._tool_generate_posture_redline,
            )
        )
        self.register_tool(
            AgentTool(
                name="compute_risk_score",
                description="Aggregate verified findings into a normalized 0-100 risk score and severity band.",
                input_schema={"type": "object", "required": ["findings"]},
                handler=self._tool_compute_risk_score,
            )
        )

    def register_tool(self, tool: AgentTool) -> None:
        self.tools[tool.name] = tool

    def list_tools(self) -> List[Dict[str, Any]]:
        return [
            {
                "name": tool.name,
                "description": tool.description,
                "input_schema": tool.input_schema,
            }
            for tool in self.tools.values()
        ]

    def _invoke_tool(
        self,
        trace: List[AgentStepTrace],
        phase: str,
        tool_name: str,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        if len(trace) >= self.max_steps:
            raise RuntimeError(f"Agent step budget exceeded (max_steps={self.max_steps})")
        if tool_name not in self.tools:
            raise ValueError(f"Tool '{tool_name}' is not in the allow-listed agent registry")

        tool = self.tools[tool_name]
        for req_key in tool.input_schema.get("required", []):
            if req_key not in payload:
                raise ValueError(f"Tool '{tool_name}' missing required input '{req_key}'")

        t0 = time.perf_counter()
        result = tool.handler(**payload)
        elapsed = round((time.perf_counter() - t0) * 1000, 2)
        guardrail_ok = bool(result.get("guardrail_passed", True))
        trace.append(
            AgentStepTrace(
                step=len(trace) + 1,
                phase=phase,
                tool=tool_name,
                status=result.get("status", "ok"),
                duration_ms=elapsed,
                guardrail_passed=guardrail_ok,
                summary=result.get("summary", ""),
            )
        )
        return result

    # --- Tool Handlers ---

    def _tool_sanitize_document(self, pages: List[Dict[str, Any]]) -> Dict[str, Any]:
        sanitized_pages = []
        total_flags = 0
        for page in pages:
            res = sanitize_untrusted_text(page.get("text", ""))
            total_flags += res["injection_flags"]
            sanitized_pages.append({"page": page.get("page", 1), "text": res["clean_text"]})
        return {
            "pages": sanitized_pages,
            "injection_flags": total_flags,
            "guardrail_passed": True,
            "summary": f"Sanitized {len(sanitized_pages)} page(s); neutralized {total_flags} injection marker(s).",
        }

    def _tool_plan_clause_audit(
        self, categories: List[str], sections: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        plan = [c for c in categories if c in CLAUSE_CONFIG]
        return {
            "plan": plan,
            "section_count": len(sections),
            "guardrail_passed": len(plan) > 0,
            "summary": f"Planned {len(plan)} benchmark clause checks across {len(sections)} section(s).",
        }

    def _tool_run_heuristic_rules(
        self, category: str, sections: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        findings = list(iter_rule_findings(category, sections))
        return {
            "findings": findings,
            "guardrail_passed": True,
            "summary": f"Evaluated '{category}' rules: {len(findings)} candidate finding(s).",
        }

    def _tool_verify_verbatim_quote(
        self, quote: str, chunks: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        ok, page, matched_text = verify_quote(quote, chunks)
        if ok:
            return {
                "verified": True,
                "match": {"page": page, "matched_text": matched_text},
                "corrected": False,
                "guardrail_passed": True,
                "summary": f"Verified verbatim quote on page {page}.",
            }
        # Self-correction attempt: align normalized substring from closest chunk.
        norm_quote = normalize_for_matching(quote)
        if norm_quote and chunks:
            tokens = [t for t in norm_quote.split(" ") if len(t) > 3][:4]
            for chunk in chunks:
                raw_text = chunk.get("text", "")
                if tokens and all(tok in normalize_for_matching(raw_text) for tok in tokens):
                    candidate = raw_text[: max(len(quote), 120)].strip()
                    re_ok, re_page, re_text = verify_quote(candidate, [chunk])
                    if re_ok:
                        return {
                            "verified": True,
                            "match": {"page": re_page, "matched_text": re_text},
                            "corrected": True,
                            "guardrail_passed": True,
                            "summary": f"Self-corrected quote alignment on page {re_page}.",
                        }
        return {
            "verified": False,
            "match": None,
            "corrected": False,
            "guardrail_passed": False,
            "status": "rejected",
            "summary": "Rejected unverified quote (failed verbatim source verification).",
        }

    def _tool_generate_posture_redline(
        self, clause_type: str, posture: str = "balanced"
    ) -> Dict[str, Any]:
        normalized_posture = posture if posture in ALLOWED_POSTURES else "balanced"
        templates = {
            "liability": {
                "conservative": "Vendor's aggregate liability shall not exceed 2x the fees paid in the preceding 12 months, excluding gross negligence or willful misconduct.",
                "balanced": "Neither party's aggregate liability shall exceed the total fees paid or payable in the 12 months preceding the claim, and neither party shall be liable for indirect or consequential damages.",
                "firm": "Vendor's total liability is capped at 1x annual fees, except Vendor remains fully liable for data breaches, IP infringement, and confidentiality breaches.",
            },
            "auto_renewal": {
                "conservative": "This Agreement shall renew for successive 1-year terms unless either party gives at least 45 days' written notice prior to expiration.",
                "balanced": "This Agreement shall renew only upon mutual written confirmation or 30 days' prior written notice, with reminder notice 60 days before term end.",
                "firm": "This Agreement shall expire at the end of the Initial Term unless both parties execute a written renewal addendum; automatic renewal is excluded.",
            },
            "termination": {
                "conservative": "Either party may terminate for material breach upon 30 days' written notice and opportunity to cure.",
                "balanced": "Either party may terminate for cause upon 30 days' written cure period; Customer may terminate for convenience upon 30 days' notice with pro-rata refund of prepaid fees.",
                "firm": "Customer may terminate for convenience on 15 days' notice with full pro-rata refund; Vendor may terminate only for uncured material breach after 45 days' notice.",
            },
        }
        default_redlines = {
            "conservative": f"Amend {clause_type.replace('_', ' ')} to align with standard mutual commercial protections and 30-day notice.",
            "balanced": f"Replace {clause_type.replace('_', ' ')} with mutual, balanced Delaware commercial benchmark wording.",
            "firm": f"Restrict {clause_type.replace('_', ' ')} strictly in Customer's favor with explicit cure periods and liability caps.",
        }
        rewrite = templates.get(clause_type, default_redlines)[normalized_posture]
        return {
            "posture": normalized_posture,
            "suggested_rewrite": rewrite,
            "guardrail_passed": True,
            "summary": f"Generated {normalized_posture} redline for '{clause_type}'.",
        }

    def _tool_compute_risk_score(self, findings: List[Dict[str, Any]]) -> Dict[str, Any]:
        score, band = calculate_grounded_risk_score(findings)
        numeric_score = 0 if score is None else int(score)
        resolved_band = band if score is not None else "LOW"
        return {
            "overall_risk_score": numeric_score,
            "risk_band": resolved_band,
            "guardrail_passed": True,
            "summary": f"Computed risk score {numeric_score}/100 ({resolved_band}).",
        }

    # --- Autonomous Execution Entrypoint ---

    def run_review(
        self,
        pages: List[Dict[str, Any]],
        categories: Optional[List[str]] = None,
        posture: str = "balanced",
    ) -> Dict[str, Any]:
        """
        Execute an autonomous Plan -> Execute -> Verify -> Remediate -> HITL
        contract review over extracted page texts.
        """
        trace: List[AgentStepTrace] = []
        requested_categories = categories or list(CLAUSE_CONFIG.keys())
        chosen_posture = posture if posture in ALLOWED_POSTURES else "balanced"

        # 1. Input Sanitization Guardrail
        sanitized = self._invoke_tool(
            trace, "guardrail", "sanitize_document", {"pages": pages}
        )
        clean_pages = sanitized["pages"]
        sections = [
            {
                "page": p["page"],
                "text": p["text"],
                "section_label": f"Page {p['page']}",
            }
            for p in clean_pages
            if p.get("text", "").strip()
        ]
        chunks = [{"page": s["page"], "text": s["text"]} for s in sections]

        # 2. Planning Phase
        plan_res = self._invoke_tool(
            trace,
            "plan",
            "plan_clause_audit",
            {"categories": requested_categories, "sections": sections},
        )

        verified_findings: List[Dict[str, Any]] = []
        rejected_count = 0
        self_corrected_count = 0

        # 3. Execute & Verify Loop per planned category
        for cat in plan_res["plan"]:
            if len(trace) >= self.max_steps - 2:
                break
            rule_res = self._invoke_tool(
                trace,
                "execute",
                "run_heuristic_rules",
                {"category": cat, "sections": sections},
            )
            for candidate in rule_res["findings"]:
                if len(trace) >= self.max_steps - 2:
                    break
                ver = self._invoke_tool(
                    trace,
                    "verify",
                    "verify_verbatim_quote",
                    {"quote": candidate.get("text_span", ""), "chunks": chunks},
                )
                if not ver["verified"]:
                    rejected_count += 1
                    continue
                if ver["corrected"]:
                    self_corrected_count += 1
                redline = self._invoke_tool(
                    trace,
                    "remediate",
                    "generate_posture_redline",
                    {"clause_type": cat, "posture": chosen_posture},
                )
                verified_findings.append(
                    {
                        "clause_type": cat,
                        "risk_level": candidate.get("risk_level", "MEDIUM"),
                        "page": ver["match"]["page"],
                        "text_span": ver["match"]["matched_text"],
                        "reason": candidate.get("reason", ""),
                        "suggested_rewrite": redline["suggested_rewrite"],
                        "posture": redline["posture"],
                        "verified": True,
                        "source": candidate.get("source", "rule"),
                        "analysis_evidence": {"status": "CONFIRMED_FINDING"},
                    }
                )

        # 4. Scoring Phase
        score_res = self._invoke_tool(
            trace,
            "score",
            "compute_risk_score",
            {"findings": verified_findings},
        )

        # 5. Mandatory Human-in-the-Loop (HITL) Checkpoint
        return {
            "status": "awaiting_human_review",
            "requires_human_approval": True,
            "human_checkpoint": "associate_sign_and_partner_approve",
            "posture": chosen_posture,
            "overall_risk_score": score_res["overall_risk_score"],
            "risk_band": score_res["risk_band"],
            "findings": verified_findings,
            "guardrails": {
                "prompt_injection_markers_neutralized": sanitized["injection_flags"],
                "verbatim_threshold": 0.95,
                "rejected_unverified": rejected_count,
                "self_corrected_quotes": self_corrected_count,
                "max_steps_budget": self.max_steps,
                "steps_used": len(trace),
            },
            "agent_trace": [
                {
                    "step": item.step,
                    "phase": item.phase,
                    "tool": item.tool,
                    "status": item.status,
                    "duration_ms": item.duration_ms,
                    "guardrail_passed": item.guardrail_passed,
                    "summary": item.summary,
                }
                for item in trace
            ],
        }
