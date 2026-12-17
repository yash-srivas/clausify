import json
import re
from typing import Dict, Any, List, Optional
from abc import ABC, abstractmethod
from tenacity import retry, stop_after_attempt, wait_exponential, retry_if_exception_type
from ..config import settings
from ..prompts import SYSTEM_PROMPT, ANALYSIS_USER_PROMPT, REWRITE_USER_PROMPT
from ..db import get_db

class BaseLLM(ABC):
    @abstractmethod
    def generate_analysis(
        self,
        clause_type: str,
        clause_definition: str,
        safe_template_text: str,
        chunks: List[Dict[str, Any]],
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        pass

    @abstractmethod
    def generate_rewrite(
        self,
        clause_type: str,
        clause_text: str,
        template_clause_text: str,
        tone: str = "neutral",
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        pass

class MockLLM(BaseLLM):
    provider = "mock"
    model = "deterministic-clause-screen"

    def generate_analysis(self, clause_type, clause_definition, safe_template_text, chunks, contract_id=None):
        from .rules import passages
        from .verifier import relevant_clause, meaningful_rewrite, normalize_for_matching

        for chunk in chunks:
            for span in passages(chunk.get("text", "")):
                quote = normalize_for_matching(span)
                if not relevant_clause(quote, clause_type):
                    continue
                rewrite = meaningful_rewrite(safe_template_text)
                aligned = bool(rewrite and quote == normalize_for_matching(rewrite))
                return {
                    "status": "FOUND",
                    "risk_level": "LOW" if aligned else "MEDIUM",
                    "text_span": span,
                    "reason": ("The extracted wording matches the recorded benchmark text." if aligned else
                               "Mock screening located relevant wording. A reviewer must compare it with the applicable policy; no compliance conclusion was inferred."),
                    "suggested_rewrite": rewrite,
                }
        return {"status": "NOT_FOUND"}

    def generate_rewrite(self, clause_type, clause_text, template_clause_text, tone="neutral", contract_id=None):
        from .verifier import meaningful_rewrite
        return {
            "suggested_rewrite": meaningful_rewrite(template_clause_text) or "",
            "rationale": "Mock mode returns available benchmark wording without model-generated edits.",
        }

class OpenAILLM(BaseLLM):
    provider = 'openai'

    def __init__(self, api_key: str, model: str = "gpt-4o-mini"):
        from openai import OpenAI
        self.client = OpenAI(api_key=api_key)
        self.model = model

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=1, min=2, max=10),
        reraise=True
    )
    def generate_analysis(
        self,
        clause_type: str,
        clause_definition: str,
        safe_template_text: str,
        chunks: List[Dict[str, Any]],
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        excerpts_formatted = "\n\n".join([
            f"[Chunk ID: {c.get('id')} | Page: {c.get('page')}]\n{c.get('text')}"
            for c in chunks
        ])

        user_content = ANALYSIS_USER_PROMPT.format(
            clause_type=clause_type,
            clause_definition=clause_definition,
            safe_template_text=safe_template_text,
            contract_excerpts=excerpts_formatted
        )

        response = self.client.chat.completions.create(
            model=self.model,
            temperature=0.0,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_content}
            ]
        )

        # Log tokens in DB
        if response.usage and contract_id:
            try:
                with get_db() as conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            INSERT INTO api_usage (service, tokens_in, tokens_out, contract_id, created_at)
                            VALUES ('llm', %s, %s, %s, NOW())
                            """,
                            (response.usage.prompt_tokens, response.usage.completion_tokens, contract_id)
                        )
            except Exception as e:
                print(f"[API Usage Log Error] {e}")

        raw_json = response.choices[0].message.content
        return json.loads(raw_json)

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=1, min=2, max=10),
        reraise=True
    )
    def generate_rewrite(
        self,
        clause_type: str,
        clause_text: str,
        template_clause_text: str,
        tone: str = "neutral",
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        user_content = REWRITE_USER_PROMPT.format(
            clause_type=clause_type,
            clause_text=clause_text,
            template_clause_text=template_clause_text,
            tone=tone
        )

        response = self.client.chat.completions.create(
            model=self.model,
            temperature=0.2,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_content}
            ]
        )

        raw_json = response.choices[0].message.content
        return json.loads(raw_json)

class GeminiLLM(BaseLLM):
    provider = 'gemini'

    def __init__(self, api_key: str, model: str = "gemini-3.1-flash-lite-preview"):
        self.api_key = api_key
        self.model = model

    def _call_gemini(self, user_content: str, temperature: float = 0.0, contract_id: Optional[str] = None) -> Dict[str, Any]:
        import httpx
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        payload = {
            "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [{"role": "user", "parts": [{"text": user_content}]}],
            "generationConfig": {
                "temperature": temperature,
                "responseMimeType": "application/json",
            },
        }
        resp = httpx.post(
            url,
            headers={"x-goog-api-key": self.api_key, "Content-Type": "application/json"},
            json=payload,
            timeout=60.0,
        )
        resp.raise_for_status()
        data = resp.json()

        usage = data.get("usageMetadata") or {}
        if usage and contract_id:
            try:
                with get_db() as conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            INSERT INTO api_usage (service, tokens_in, tokens_out, contract_id, created_at)
                            VALUES ('llm', %s, %s, %s, NOW())
                            """,
                            (usage.get("promptTokenCount", 0), usage.get("candidatesTokenCount", 0), contract_id)
                        )
            except Exception as e:
                print(f"[API Usage Log Error] {e}")

        parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
        raw_text = "".join(p.get("text", "") for p in parts if not p.get("thought"))
        if not raw_text and parts:
            raw_text = parts[-1].get("text", "")
        raw_text = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_text.strip(), flags=re.IGNORECASE)
        return json.loads(raw_text)

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=1, min=2, max=10),
        reraise=True
    )
    def generate_analysis(
        self,
        clause_type: str,
        clause_definition: str,
        safe_template_text: str,
        chunks: List[Dict[str, Any]],
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        excerpts_formatted = "\n\n".join([
            f"[Chunk ID: {c.get('id')} | Page: {c.get('page')}]\n{c.get('text')}"
            for c in chunks
        ])
        user_content = ANALYSIS_USER_PROMPT.format(
            clause_type=clause_type,
            clause_definition=clause_definition,
            safe_template_text=safe_template_text,
            contract_excerpts=excerpts_formatted
        )
        return self._call_gemini(user_content, temperature=0.0, contract_id=contract_id)

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=1, min=2, max=10),
        reraise=True
    )
    def generate_rewrite(
        self,
        clause_type: str,
        clause_text: str,
        template_clause_text: str,
        tone: str = "neutral",
        contract_id: Optional[str] = None
    ) -> Dict[str, Any]:
        user_content = REWRITE_USER_PROMPT.format(
            clause_type=clause_type,
            clause_text=clause_text,
            template_clause_text=template_clause_text,
            tone=tone
        )
        return self._call_gemini(user_content, temperature=0.2, contract_id=contract_id)


def get_llm() -> BaseLLM:
    if settings.llm_provider == "gemini" and settings.gemini_api_key:
        return GeminiLLM(api_key=settings.gemini_api_key, model=settings.gemini_model)
    if settings.llm_provider == "openai" and settings.openai_api_key:
        return OpenAILLM(api_key=settings.openai_api_key, model=settings.llm_model)
    return MockLLM()

