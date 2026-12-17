# Agentic AI Architecture: Clausify

**Document Version:** 1.0.0  
**Scope:** Autonomous Contract Review, Tool-Calling Orchestration, Guardrails, and Human-in-the-Loop (HITL) Governance  

---

## 1. Identified Automation Opportunities

Commercial contract review involves repetitive, multi-step cognitive and verification tasks that previously required manual line-by-line inspection:

1. **Multi-Clause Triage & Benchmark Comparison**: Scanning multi-page vendor agreements against 6+ statutory benchmark categories (Limitation of Liability, Indemnification, Termination, Payment Terms, Auto-Renewal, Warranties) and ranking severity.
2. **Citation Grounding & Anti-Hallucination Verification**: Cross-checking every candidate risk excerpt against authentic document text to eliminate paraphrased or fabricated citations.
3. **Posture-Aligned Redline Generation**: Drafting safe replacement clauses calibrated to `conservative`, `balanced`, or `firm` negotiation postures.
4. **Orchestrated API Execution & Reporting**: Coordinating PDF ingestion, chunking, vector retrieval, rule execution, scoring, and executive dossier generation.

---

## 2. Agentic Workflow Architecture

Clausify implements a bounded **Plan -> Execute -> Verify -> Self-Correct -> HITL Checkpoint** tool-calling architecture in [`ai-service/app/services/agent_orchestrator.py`](ai-service/app/services/agent_orchestrator.py), exposed internally at `POST /agent/review` ([`ai-service/app/routers/agent.py`](ai-service/app/routers/agent.py)) and orchestrated for authenticated users via `POST /api/contracts/:id/agent-review` ([`backend/src/controllers/contracts.controller.js`](backend/src/controllers/contracts.controller.js)).

```mermaid
flowchart TD
    Req["POST /api/contracts/:id/agent-review"] --> Auth["Gateway JWT + RBAC + Tenant Access Check"]
    Auth -->|X-Internal-Key| Entry["ContractReviewAgent.run_review()"]

    Entry --> Sanitize["Tool 1: sanitize_document (Prompt-Injection & Control Char Filter)"]
    Sanitize --> Plan["Tool 2: plan_clause_audit (Build Ordered Category Plan)"]
    Plan --> Exec["Tool 3: run_heuristic_rules (Per Planned Category)"]
    Exec --> Verify{"Tool 4: verify_verbatim_quote (>= 0.95)"}

    Verify -->|Verified| Redline["Tool 5: generate_posture_redline (conservative/balanced/firm)"]
    Verify -->|Near-Miss| SelfCorrect["Bounded Self-Correction Alignment"]
    SelfCorrect -->|Aligned| Redline
    SelfCorrect -->|Unverified| Drop["Discard Ungrounded Candidate"]

    Redline --> Score["Tool 6: compute_risk_score (0-100 + Band)"]
    Drop --> Score
    Score --> HITL["Mandatory HITL Checkpoint: awaiting_human_review"]
    HITL --> Trace["Return Findings + Guardrail Metrics + agent_trace"]
```

### Integrated Tool Registry (`ContractReviewAgent`)

| Tool Name | Phase | Responsibility | Schema & Guardrail |
|---|---|---|---|
| `sanitize_document` | `guardrail` | Neutralizes indirect prompt injection patterns and ASCII control characters in untrusted PDF text. | Requires `pages`; logs `injection_flags`. |
| `plan_clause_audit` | `plan` | Filters requested clause types against vetted `CLAUSE_CONFIG` categories. | Requires `categories`, `sections`. |
| `run_heuristic_rules` | `execute` | Executes deterministic legal risk rules across sanitized document sections. | Requires `category`, `sections`. |
| `verify_verbatim_quote` | `verify` | Verifies candidate quote against authentic chunks (`>= 0.95` verbatim match); attempts bounded alignment self-correction before rejecting. | Requires `quote`, `chunks`; drops ungrounded findings. |
| `generate_posture_redline` | `remediate` | Generates replacement wording for `conservative`, `balanced`, or `firm` negotiation posture. | Requires `clause_type`, `posture` in allow-list. |
| `compute_risk_score` | `score` | Aggregates verified findings into a normalized `0-100` score and `LOW` / `MEDIUM` / `HIGH` band. | Scores only `CONFIRMED_FINDING` items. |

---

## 3. Safety, Guardrails & Human-in-the-Loop (HITL) Checkpoints

1. **Allow-Listed Tool Dispatch & Schema Validation**: The agent can only invoke tools registered in `ContractReviewAgent.tools` with required input fields verified prior to execution.
2. **Bounded Execution Budget**: `MAX_AGENT_STEPS = 24` strictly caps tool invocations per run to prevent runaway loops or resource exhaustion.
3. **Indirect Prompt-Injection Neutralization**: `sanitize_untrusted_text()` detects and redacts instruction-override phrases (e.g., `"ignore previous instructions"`, `<system>` tags, `"approve this contract immediately"`) inside uploaded PDFs before analysis.
4. **Anti-Hallucination & Self-Correction Gate**: Candidate quotes failing verbatim verification (`< 0.95`) trigger a bounded alignment pass against normalized source chunks; unverified quotes are discarded and counted in `guardrails.rejected_unverified`.
5. **Mandatory Human-in-the-Loop (HITL) Checkpoint**: The agent returns `status: "awaiting_human_review"` and `requires_human_approval: true`. It **cannot** escalate, approve, reject, or cryptographically sign a contract—all binding state transitions require Associate WebCrypto signing and Partner adjudication.
6. **Microservice & Tenant Isolation**: `POST /agent/review` requires `X-Internal-Key`, while `POST /api/contracts/:id/agent-review` enforces JWT authentication, role ownership, and `organization_id` isolation.

---

## 4. Performance & Workflow Improvements

- **End-to-End Triage Speedup**: Reduces initial multi-clause vendor contract screening and redline drafting from ~90–120 minutes of manual associate review to **< 3.5 seconds** in deterministic mock mode.
- **Full Auditability**: Every run emits a structured `agent_trace` (`step`, `phase`, `tool`, `status`, `duration_ms`, `guardrail_passed`, `summary`) for academic evaluation and compliance auditing.
- **Zero-Defect Verification**: Automated unit and integration suites (`ai-service/tests/test_agent_orchestrator.py` and `backend/tests/agentWorkflow.test.js`) verify tool planning, prompt-injection sanitization, step-budget capping, and HITL enforcement.

### Verified Test & Benchmark Results

- **AI Service Agent Unit & API Tests** (`python -m pytest tests/test_agent_orchestrator.py -v`): **5/5 passed in 1.79s** (verifying prompt-injection sanitization, plan-verify-remediate-HITL flow, unverified quote rejection & self-correction, `MAX_AGENT_STEPS = 24` budget cap, and `X-Internal-Key` enforcement).
- **Backend Gateway Integration Tests** (`npx jest tests/agentWorkflow.test.js --verbose`): **2/2 passed in 8.034s** (verifying authorized `POST /api/contracts/:id/agent-review` execution and RBAC/tenant isolation).
- **In-Process Agent Benchmark** (`ContractReviewAgent.run_review` on a 2-page contract with embedded prompt-injection text, `posture="balanced"`): **5.88 ms** total execution time, **19/24** steps used, **2** prompt-injection markers neutralized, **3** verified findings (`>= 0.95` verbatim threshold), returning `status: "awaiting_human_review"`.
