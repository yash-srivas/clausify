from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Header, HTTPException, status
from pydantic import BaseModel, Field

from ..config import settings
from ..db import get_db
from ..services.agent_orchestrator import ALLOWED_POSTURES, ContractReviewAgent

router = APIRouter(prefix="/agent", tags=["Agentic AI"])


def _verify_internal_key(x_internal_key: Optional[str]) -> None:
    if not x_internal_key or x_internal_key != settings.internal_api_key:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": {"code": "UNAUTHORIZED", "message": "Invalid or missing X-Internal-Key"}},
        )


class AgentPageInput(BaseModel):
    page: int = Field(..., ge=1)
    text: str = Field(..., min_length=1, max_length=100000)


class AgentReviewRequest(BaseModel):
    contract_id: Optional[str] = None
    pages: Optional[List[AgentPageInput]] = None
    categories: Optional[List[str]] = None
    posture: str = Field(default="balanced")


@router.get("/tools")
async def list_agent_tools(x_internal_key: Optional[str] = Header(None)) -> Dict[str, Any]:
    _verify_internal_key(x_internal_key)
    agent = ContractReviewAgent()
    return {
        "agent": "ContractReviewAgent",
        "architecture": "Plan -> Execute -> Verify -> Self-Correct -> HITL Checkpoint",
        "max_steps": agent.max_steps,
        "allowed_postures": list(ALLOWED_POSTURES),
        "tools": agent.list_tools(),
    }


@router.post("/review")
async def run_agent_review(
    req: AgentReviewRequest,
    x_internal_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _verify_internal_key(x_internal_key)
    if req.posture not in ALLOWED_POSTURES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": {"code": "INVALID_POSTURE", "message": f"Posture must be one of {ALLOWED_POSTURES}"}},
        )

    pages_payload: List[Dict[str, Any]] = []
    if req.pages:
        pages_payload = [{"page": p.page, "text": p.text} for p in req.pages]
    elif req.contract_id:
        with get_db() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT page, string_agg(text, E'\n' ORDER BY chunk_index) AS page_text
                FROM contract_chunks
                WHERE contract_id = %s
                GROUP BY page
                ORDER BY page ASC
                """,
                (req.contract_id,),
            )
            rows = cur.fetchall()
        if not rows:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"error": {"code": "CONTRACT_CHUNKS_NOT_FOUND", "message": "No ingested chunks found for contract"}},
            )
        pages_payload = [{"page": int(r[0]), "text": r[1] or ""} for r in rows]
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": {"code": "INPUT_REQUIRED", "message": "Either contract_id or pages must be provided"}},
        )

    agent = ContractReviewAgent()
    return agent.run_review(
        pages=pages_payload,
        categories=req.categories,
        posture=req.posture,
    )
