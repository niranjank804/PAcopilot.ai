import uuid
from typing import Literal

from pydantic import BaseModel, Field

from src.core.config import settings


class ToolDefinition(BaseModel):
    name: str
    description: str
    input_schema: dict


class ToolCall(BaseModel):
    id: str
    name: str
    input: dict


class ToolResult(BaseModel):
    tool_call_id: str
    content: str
    is_error: bool = False


class Attachment(BaseModel):
    filename: str
    # image/jpeg, image/png, or application/pdf only — Claude reads these
    # natively (real vision/document understanding, not OCR). DOCX has no
    # native Claude content type, so its text is extracted server-side and
    # folded into the message text instead; it never reaches this model.
    media_type: Literal["image/jpeg", "image/png", "application/pdf"]
    data: str  # base64, no data: URL prefix


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str
    attachments: list[Attachment] | None = None
    tool_calls: list[ToolCall] | None = None
    tool_results: list[ToolResult] | None = None


class ChatRequest(BaseModel):
    messages: list[ChatMessage]

    # The system prompt is split by *stability*, not by meaning. `system`
    # holds what is identical across requests for a given agent (persona
    # instructions, safety rules); `system_context` holds what varies per
    # request (retrieved knowledge, live connection state).
    #
    # Callers declare stability; providers decide what to do with it. The
    # Anthropic provider places a cache breakpoint between the two, which
    # only works because the volatile half sits after the stable half —
    # a prefix match is byte-exact, so one varying token early in the
    # prompt makes everything after it uncacheable.
    system: str | None = None
    system_context: str | None = None

    model: str
    # Defaults to the configured budget rather than a literal so the
    # ceiling moves with AI_MAX_TOKENS — see the note there on why it
    # must account for thinking tokens too.
    max_tokens: int = Field(default_factory=lambda: settings.AI_MAX_TOKENS)
    tools: list[ToolDefinition] | None = None
    # "none" keeps the tools declared but stops the model calling any. The
    # final answer after the round budget runs out needs this rather than
    # dropping the tools: a request whose history holds tool_use and
    # tool_result blocks must still define tools, or the API rejects it
    # with a 400 (that dropped every long TI run at its last step).
    tool_choice: Literal["auto", "none"] | None = None


class Usage(BaseModel):
    input_tokens: int
    output_tokens: int

    # Provider-neutral cache accounting. Zero on providers without a cache,
    # so callers can always read them. Priced differently from
    # input_tokens: reads are far cheaper, writes carry a premium.
    cache_creation_input_tokens: int = 0
    cache_read_input_tokens: int = 0


class ChatResponse(BaseModel):
    content: str
    model: str
    stop_reason: str | None
    usage: Usage
    tool_calls: list[ToolCall] | None = None


class StreamEvent(BaseModel):
    type: Literal["text_delta", "message_stop"]
    text: str | None = None
    usage: Usage | None = None
    tool_calls: list[ToolCall] | None = None
    stop_reason: str | None = None


class OrchestratedStreamEvent(BaseModel):
    # "start" carries the conversation id before any text, so a client
    # whose connection drops mid-answer can still find the saved reply.
    # "route" says which model answers and why, before the first word.
    type: Literal["start", "route", "text_delta", "tool_call", "done"]
    text: str | None = None
    conversation_id: uuid.UUID | None = None
    message_id: uuid.UUID | None = None
    usage: Usage | None = None
    estimated_cost_usd: float | None = None
    tool_name: str | None = None
    tool_status: Literal["success", "error"] | None = None
    # From the application's tool classification (ai/tools/classification.py):
    # READ / VALIDATE / WRITE / EXECUTE, a category, the object acted on, the
    # evidence source, whether the effect waits for human approval, timing.
    tool_access: str | None = None
    tool_category: str | None = None
    tool_target: str | None = None
    tool_evidence: str | None = None
    tool_requires_approval: bool | None = None
    tool_duration_ms: int | None = None
    # {model, tier, requested, reason} — on "route", and on "done" with
    # fell_back and the model that actually answered.
    route: dict | None = None
    # The task this turn belongs to (task memory): {id, title, status}, on
    # "start" and again on "done" with the status the turn left it in.
    task: dict | None = None
