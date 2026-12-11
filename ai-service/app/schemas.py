from pydantic import BaseModel, ConfigDict, Field
from typing import List, Optional
from uuid import UUID

class HealthResponse(BaseModel):
    status: str
    service: str
    database: str
    embedding_provider: str
    llm_provider: str

class AnalysisRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contract_id: str
    analysis_revision: str

class IngestRequest(AnalysisRunRequest):
    pass

class IngestResponse(BaseModel):
    contract_id: str
    page_count: int
    chunk_count: int

class EmbedTemplateRequest(BaseModel):
    template_id: str

class EmbedTemplateResponse(BaseModel):
    template_id: str
    clauses_embedded: int

class FindingModel(BaseModel):
    clause_type: str
    risk_level: Optional[str] = Field(description="LOW, MEDIUM or HIGH for scored findings; null for coverage warnings")
    page: Optional[int]
    text_span: str
    reason: str
    suggested_rewrite: Optional[str] = None
    source: str = "llm"
    template_clause_id: Optional[str] = None
    verified: bool = True
    analysis_evidence: dict

class AnalyzeStats(BaseModel):
    clauses_analyzed: int
    findings: int
    rejected_unverified: int
    cache_hits: int
    coverage_warnings: int
    reviewed_clauses: int
    observations: int

class AnalyzeRequest(AnalysisRunRequest):
    pass

class AnalyzeResponse(BaseModel):
    contract_id: str
    overall_risk_score: Optional[int]
    risk_band: str
    findings: List[FindingModel]
    stats: AnalyzeStats
    analysis_context: dict

class RewriteRequest(BaseModel):
    finding_id: Optional[str] = None
    clause_text: Optional[str] = None
    clause_type: str
    template_clause_text: str
    tone: Optional[str] = "neutral"

class RewriteResponse(BaseModel):
    suggested_rewrite: str
    rationale: str

