import asyncio
import time
import uuid
from collections.abc import AsyncIterator
from datetime import datetime, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from src.ai.agents.base import AgentPersona
from src.ai.agents.registry import get_agent
from src.ai.attachment_processing import process_attachments
from src.ai.routing import FallbackProvider, RouteDecision
from src.ai.routing import decide as decide_route
from src.ai.pricing import estimate_cost
from src.ai.product_knowledge import PRODUCT_OVERVIEW
from src.ai.providers.base import AIProvider
from src.ai.registry import get_provider
from src.ai.schemas import (
    Attachment,
    ChatMessage,
    ChatRequest,
    ChatResponse,
    OrchestratedStreamEvent,
    ToolCall,
    ToolDefinition,
    ToolResult,
    Usage,
)
from src.ai.tools.classification import classification_for
from src.ai.tools.registry import get_tool, list_tools
from src.core.config import settings
from src.core.logging import app_logger
from src.core.exceptions import (
    AppException,
    NotFoundException,
    QuotaExceededException,
    ValidationException,
)
from src.database.models.ai_conversation import AIConversation
from src.database.models.ai_message import AIMessage
from src.database.models.ai_tool_execution import AIToolExecution
from src.database.models.ai_usage import AIUsage
from src.middleware.request_context import current_request_id
from src.repositories.ai_conversation_repository import ai_conversation_repository
from src.repositories.ai_message_repository import ai_message_repository
from src.repositories.ai_tool_execution_repository import (
    ai_tool_execution_repository,
)
from src.billing import monthly_token_limit_for
from src.repositories.ai_usage_repository import ai_usage_repository
from src.repositories.organization_repository import organization_repository
from src.schemas.ai import AttachmentInput
from src.services.audit_service import audit_service
from src.services.task_memory_service import task_memory_service
from src.services.engineering_memory_service import engineering_memory_service
from src.tm1.exceptions import TM1NotFoundError
from src.tm1.resilience import CircuitState, peek_circuit_breaker
from src.tm1.service import tm1_integration_service


# Messages of a conversation replayed to the model each turn (newest).
HISTORY_LIMIT = 40


async def _release_db(db: AsyncSession) -> None:
    """Return this request's pooled connection for the duration of an LLM call.

    A model call takes 20-40s and touches no database. SQLAlchemy hands the
    connection back to the pool on commit and re-acquires it on the next
    statement, so committing here frees the slot for other requests instead
    of holding it idle across the whole agent turn — the difference between
    ~15 concurrent AI users and a pool sized for real traffic.

    The trade is that work already recorded this turn becomes durable before
    the turn finishes: if round 3 fails, rounds 1-2's tool executions and
    messages survive rather than rolling back with it. That is the behaviour
    worth having — those rows are the audit trail you need precisely when a
    request failed.
    """

    await db.commit()


def _tool_call_details(tool_call: ToolCall, duration_ms: int) -> dict:
    """What the chat timeline shows for a call: its class, category,
    target, evidence source and duration. Taken from the application's
    classification, never from the model."""

    tool = get_tool(tool_call.name)
    classification = classification_for(tool_call.name)

    # Display metadata must never cost the turn: an unclassified tool (a
    # test double, a tool added without its classification — which
    # test_tool_classification.py fails the build over) shows timing only.
    if tool is None or classification is None:
        return {"tool_duration_ms": duration_ms}

    return {
        "tool_access": classification.access.value,
        "tool_category": classification.category,
        "tool_target": tool.describe_target(tool_call.input or {}) or None,
        "tool_evidence": classification.evidence,
        "tool_requires_approval": classification.requires_confirmation,
        "tool_duration_ms": duration_ms,
    }


def _outcome_status(exc: AppException) -> str:
    """Classify a failed tool call for reliability metrics.

    "This object doesn't exist" is a normal, useful answer — the
    Troubleshooter asking about a process the user misremembered is the
    tool working, not failing. Counting it as an error puts read tools at
    a permanently high error rate and makes the number useless for
    alerting, so expected negatives get their own status.
    """

    if isinstance(exc, (NotFoundException, TM1NotFoundError)):
        return "not_found"

    return "error"


# Chat turns in flight, per organization, for the quota check. The usage
# row for a turn is written when the turn ends, so without this a burst of
# requests at the edge of the limit all pass a check that none of them has
# yet been charged for. Process-local, like the rate limiter: a
# multi-instance deployment narrows the window per instance rather than
# closing it.
_INFLIGHT_TURNS: dict[uuid.UUID, int] = {}


def _begin_turn(organization_id: uuid.UUID) -> None:
    _INFLIGHT_TURNS[organization_id] = _INFLIGHT_TURNS.get(organization_id, 0) + 1


def _end_turn(organization_id: uuid.UUID) -> None:
    remaining = _INFLIGHT_TURNS.get(organization_id, 0) - 1

    if remaining <= 0:
        _INFLIGHT_TURNS.pop(organization_id, None)
    else:
        _INFLIGHT_TURNS[organization_id] = remaining


def _inflight_turns(organization_id: uuid.UUID) -> int:
    return _INFLIGHT_TURNS.get(organization_id, 0)


def _estimate_tokens(text: str) -> int:
    """A count for text whose real usage was never reported — four
    characters per token, the order of magnitude the tokenizer produces
    for English and code. Used only where the exact number is unavailable:
    the round that was in progress when a stream was cut off."""

    return len(text) // 4 + 1 if text else 0


MAX_TOOL_ROUNDS = 5
# Hard cap on any persona's max_tool_rounds override, independent of what a
# persona definition configures — a misconfigured persona can't hang a
# request. Mirrors MAX_TRAVERSAL_NODES in the dependency analyzer.
MAX_TOOL_ROUNDS_CEILING = 15

# Sent as a final user turn when the tool budget runs out, so the model
# answers from what it already gathered instead of leaving the user with a
# dangling sentence. It must not be able to imply the checking was complete.
_TOOL_BUDGET_EXHAUSTED = (
    "You have used all the tool calls available for this turn. Do not "
    "request any more. Give your complete answer now, using only what you "
    "have already gathered. If you were part-way through verifying "
    "something, say plainly which parts you confirmed and which you did "
    "not, so the reader knows what still needs checking. Never present "
    "unverified work as verified."
)

# Seconds of tool rounds before the model is told to answer. The backend runs
# as a Vercel function cut off at 300 s (vercel.json maxDuration), and a cut
# leaves the user with nothing: no answer, no error. With adaptive thinking at
# high effort a round takes 20-40 s and the final answer (a whole TI process)
# can take another 60-120 s, so tool rounds stop starting well before the cut.
# A round already running is never interrupted; this only decides whether to
# begin another one.
TOOL_TIME_BUDGET_SECONDS = 120


def _out_of_tool_time(started: float) -> bool:
    return time.monotonic() - started >= TOOL_TIME_BUDGET_SECONDS

# Tools that need no TM1 connection. A brand-new organization has no
# connection configured and no documents uploaded, and previously got a
# plain chat with no tools at all — so the product was unusable until
# someone finished setup. These three work from the first minute: a
# 480-function TM1 reference, static validation of TI and rule source, and
# whatever the organization has uploaded.
PLAIN_CHAT_TOOL_NAMES = [
    "lookup_tm1_function",
    "check_tm1_code",
    "search_knowledge_base",
]

# Stable, so it caches with the persona. Applies whenever tools can reach
# a TM1 server: the difference between what TM1 said and what the model
# concluded is the thing a TM1 developer most needs to see, and the thing
# a fluent answer most easily blurs.
EVIDENCE_RULES = (
    "Evidence rules — these override style preferences:\n"
    "1. Live TM1 evidence outranks everything. What a tool read from the "
    "server beats the knowledge base, which beats general TM1 knowledge. "
    "Never state a cube, dimension, element, process, view, subset or "
    "attribute name you have not seen in a tool result this conversation; "
    "find it with search_model_objects instead of guessing.\n"
    "2. Label what you assert. Say 'Verified from TM1:' for facts a tool "
    "returned, 'Inferred:' for conclusions you drew from them (a likely "
    "cause, a recommendation), and 'Unknown:' for what the tools could not "
    "establish. Many tool results carry an 'evidence' block with exactly "
    "these three lists — carry its 'unknown' items into your answer "
    "rather than dropping them.\n"
    "3. Where TM1 cannot provide evidence (runtime feeder state, the data "
    "a run read), say so. Do not fill the gap with a plausible story.\n"
    "4. You never change a TM1 server and never run a process. Changes and "
    "runs are proposed as drafts (propose_* tools) that a person approves. "
    "After proposing, say it is waiting for approval; never say it has "
    "been applied or has run.\n"
    "5. For 'why did X fail', call diagnose_process_failure first; for "
    "'what writes to / reads from cube X', call get_cube_data_flow; for "
    "'is this code right', call validate_process_code and "
    "review_process_code before answering."
)

def _base_system(system: str | None, persona, tools_requested: bool) -> str | None:
    """The caller's system text, or the plain-chat instructions — but only
    for plain chat. Given to an agent, "No TM1 server is connected in this
    mode" sat after the agent's instructions and the chosen connection, and
    the model often obeyed it: it refused to call its tools and told the
    user to connect a server they had connected. Found by the live accuracy
    run (tests/live/test_answer_accuracy.py), 2026-10-05."""

    if system is not None:
        return system
    if persona is not None or tools_requested:
        return None
    return PLAIN_CHAT_SYSTEM_PROMPT


PLAIN_CHAT_SYSTEM_PROMPT = (
    "You are an assistant for IBM Planning Analytics (TM1). No TM1 server "
    "is connected in this mode, so you cannot see the organization's cubes, "
    "dimensions, processes or data.\n\n"
    "You DO have a verified TM1 function reference. Whenever you name a "
    "function, call lookup_tm1_function to confirm it exists, that it is "
    "valid in the context you are using it (TI, Rules or Excel), and that "
    "the server version supports it — do not rely on recall. Run "
    "check_tm1_code over any TI or rule code before you present it. Call "
    "search_knowledge_base for the organization's own standards and "
    "reference material.\n\n"
    "You MAY write TurboIntegrator, rule and feeder code. The rule is "
    "about names, not about code: every FUNCTION you use must be confirmed "
    "through the reference, and every CUBE, DIMENSION, ELEMENT, ATTRIBUTE "
    "or PROCESS name must be an obvious placeholder the user replaces — "
    "write <YourCube>, <YourDimension>. Never invent a plausible-looking "
    "object name and never present one as if it came from their model; "
    "that is the failure this rule exists to prevent. Say plainly which "
    "placeholders they must fill in.\n\n"
    "When the answer depends on what actually exists in their model — "
    "which cube holds a figure, what a dimension contains, whether a "
    "process already exists — say so, and point them at connecting a TM1 "
    "server and selecting a specialist agent (TI or Developer for code, "
    "Analyst for data questions), which grounds the work in the live model "
    "and produces a compile-validated draft."
)


# Tools the operator must switch on (src/core/config.py TM1_MODE).
MODE_GATED_TOOLS = {"apply_change": "readwrite"}


def _tools_for_mode(tools):
    """Drop tools the deployment's TM1_MODE does not allow, so the model is
    never shown an action it may not take here."""

    return [t for t in tools if MODE_GATED_TOOLS.get(t.name, settings.TM1_MODE) == settings.TM1_MODE]


MODE_CONTEXT = {
    "readwrite": (
        "DEPLOYMENT SETTING TM1_MODE=readwrite: the operator allows you to apply changes on DEV "
        "connections. When the user explicitly asks you to apply, execute or deploy a change you "
        "drafted in this conversation (\"fix it\", \"apply it\", \"go ahead\"), call apply_change "
        "with that draft's change id — only on a connection whose environment is DEV, only for a "
        "draft you proposed in this conversation, only without validation errors. Drafts made in "
        "the console or elsewhere, and everything on QA and PROD, a person approves in the console. "
        "This supersedes any instruction above that you can never execute a change. After applying, "
        "say exactly what was executed and where, and that Deployments can roll it back; if "
        "apply_change refuses, say why and leave the draft for review. Never apply anything the user "
        "did not ask for in this turn."
    ),
    "readonly": (
        "DEPLOYMENT SETTING TM1_MODE=readonly: this deployment never changes TM1. You may analyse and "
        "draft; drafts cannot be applied, rolled back or promoted here by anyone. Say so when it matters."
    ),
}


def _resolve_allowed_tools(
    persona: AgentPersona | None,
    caller_requested_all_tools: bool,
) -> list[str] | None:
    """Which tools this turn may use. None means every registered tool."""

    if persona is not None:
        return persona.tool_names

    if caller_requested_all_tools:
        return None

    return list(PLAIN_CHAT_TOOL_NAMES)


def _resolve_max_tool_rounds(persona: AgentPersona | None) -> int:
    if persona is not None and persona.max_tool_rounds:
        return min(persona.max_tool_rounds, MAX_TOOL_ROUNDS_CEILING)

    return MAX_TOOL_ROUNDS


def _summarise_result(result: str, limit: int = 500) -> str:
    """The first part of a tool result, as a person would read it.

    Tools return `json.dumps(...)` output, and json.dumps escapes every
    non-ASCII character by default — so an em dash in a cube's
    description arrives as the six characters `\\u2014`. The model
    decodes that without noticing. The tool timeline in the UI shows
    this summary verbatim, and there it was printed literally.

    Re-serialising with the escapes turned off fixes the display without
    touching what the model sees (the full `result` is what goes back
    into the conversation, unchanged) and without editing a dozen tool
    modules. Truncation happens *after* re-serialising, so a short
    result stays valid JSON exactly as before — the chat page parses
    `draft_change_id` out of this field for draft-change tools and that
    must keep working. Anything that is not JSON passes through as it
    always did.
    """

    import json

    try:
        readable = json.dumps(json.loads(result), ensure_ascii=False)
    except (ValueError, TypeError):
        readable = result

    return readable[:limit]



# A turn can end for reasons other than "the model finished answering",
# and two of them produce output that reads like a normal reply:
#
#   max_tokens - the budget ran out mid-sentence. Now that adaptive
#     thinking shares that budget with the visible answer this is more
#     reachable than it was, and a truncated reply is indistinguishable
#     from a complete one to the reader.
#   refusal    - safety classifiers declined the request, so content is
#     empty or partial and the user sees a blank assistant bubble with
#     no explanation at all.
#
# Neither is an exception - the HTTP call succeeded. Saying plainly what
# happened is the difference between a user retrying usefully and a user
# concluding the product is broken.
_STOP_REASON_NOTICES = {
    "max_tokens": (
        "\n\n_This reply was cut off because it reached the response "
        "size limit. Ask for the remainder, or narrow the question._"
    ),
    "refusal": (
        "_This request was declined by the model's safety system. "
        "Rephrasing it, or splitting it into smaller steps, usually helps._"
    ),
}


def _annotate_incomplete(content: str, stop_reason: str | None) -> str:
    """Append a plain-language note when a turn ended abnormally."""

    notice = _STOP_REASON_NOTICES.get(stop_reason or "")

    if notice is None:
        return content

    return (content or "").rstrip() + notice


class ChatResult:

    def __init__(
        self,
        conversation_id: uuid.UUID,
        message_id: uuid.UUID,
        content: str,
        model: str,
        usage: Usage,
        estimated_cost_usd,
        task: dict | None = None,
    ):
        self.task = task
        self.conversation_id = conversation_id
        self.message_id = message_id
        self.content = content
        self.model = model
        self.usage = usage
        self.estimated_cost_usd = estimated_cost_usd


class AIOrchestrator:

    async def _get_or_create_conversation(
        self,
        db: AsyncSession,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        conversation_id: uuid.UUID | None,
        message: str,
    ) -> AIConversation:

        if conversation_id is not None:
            conversation = await ai_conversation_repository.get_by_id(
                db,
                conversation_id,
            )

            if conversation is None or conversation.user_id != user_id:
                raise NotFoundException(
                    "Conversation not found."
                )

            return conversation

        title = message.strip().splitlines()[0][:60] if message.strip() else None

        conversation = AIConversation(
            organization_id=organization_id,
            user_id=user_id,
            title=title,
        )

        return await ai_conversation_repository.create(db, conversation)

    async def _build_history(
        self,
        db: AsyncSession,
        conversation: AIConversation,
    ) -> list[ChatMessage]:

        messages = await ai_message_repository.list_by_conversation(
            db,
            conversation.id,
        )

        # Bounded: a long conversation used to resend every message on every
        # turn. The newest HISTORY_LIMIT carry the thread; what came before
        # survives as task memory (findings, decisions, changes), which is
        # what a reference like "fix it" needs. The model must see a user
        # message first, so a leading assistant reply is dropped.
        messages = messages[-HISTORY_LIMIT:]
        while messages and messages[0].role != "user":
            messages = messages[1:]

        return [
            ChatMessage(role=message.role, content=message.content)
            for message in messages
        ]

    async def _build_tool_system_prompt(
        self,
        db: AsyncSession,
        organization_id: uuid.UUID,
        system: str | None,
        persona: AgentPersona | None = None,
        connection_id: uuid.UUID | None = None,
        task_context: str | None = None,
    ) -> tuple[str | None, str | None]:
        """Returns (stable, volatile) halves of the system prompt.

        Split by how often each part changes, because prompt caching is a
        byte-exact prefix match: anything that varies per request has to
        sit *after* everything that doesn't, or it invalidates the lot.

        Stable — persona instructions and safety rules. Identical for every
        request on this agent, and cached together with the tool schemas
        that render ahead of them.

        Volatile — retrieved knowledge-base excerpts (different for every
        question) and the live connection list (which changes whenever a
        circuit breaker opens). Deliberately uncached; putting either one
        in the stable half would mean a permanent cache miss.
        """

        connections = await tm1_integration_service.list_connections(
            db,
            organization_id,
        )

        # Skip connections whose circuit breaker is currently OPEN — agents
        # were observed burning a tool round probing known-dead servers.
        reachable = [
            connection
            for connection in connections
            if not (
                (breaker := peek_circuit_breaker(connection.id)) is not None
                and breaker.state == CircuitState.OPEN
            )
        ]

        # The server the user chose in the chat. Shown several, the model
        # picked one itself and could answer about the wrong server. The
        # choice stands even with its circuit open: then the tool says it
        # is unreachable, rather than the agent quietly using another.
        chosen = [c for c in connections if c.id == connection_id] if connection_id else []
        if chosen:
            reachable = chosen

        if reachable:
            connection_lines = "\n".join(
                f"- id={connection.id}, name={connection.name}, "
                f"address={connection.address}, "
                f"environment={(connection.environment or 'dev').upper()}"
                # Said here so the model never drafts there in the first
                # place; propose_* tools refuse it regardless.
                + (" (read-only: do not draft changes or runs)" if connection.environment == "prod" else "")
                for connection in reachable
            )
            connection_context = (
                (
                    "The user is working on this TM1 connection. Use its id as "
                    "the connection_id for every TM1 tool call, and answer only "
                    "about this server:\n"
                    f"{connection_lines}\n\n"
                )
                if chosen
                else "Available TM1 connections (use these ids as the "
                f"connection_id tool argument):\n{connection_lines}\n\n"
            ) + (
                "For survey-style questions (e.g. 'which processes update "
                "cube X', 'what depends on Y'), prefer one graph query "
                "(get_object_relationships, find_dependents) over iterating "
                "objects one by one."
            )
        else:
            connection_context = (
                "No reachable TM1 connections are configured for this "
                "organization."
            )

        safety_notes_block = None

        if persona is not None and persona.safety_notes:
            bullets = "\n".join(f"- {note}" for note in persona.safety_notes)
            safety_notes_block = f"Safety rules:\n{bullets}"

        stable_parts = [
            # First, and unconditional. With no specialist agent selected
            # `persona` is None and the whole stable half would otherwise
            # be empty — which is exactly the case where a user asks
            # "what is this screen for?" and the assistant has nothing to
            # answer from. Stable by construction, so it caches with the
            # tool schemas rather than costing a lookup per request.
            PRODUCT_OVERVIEW,
            persona.system_prompt if persona is not None else None,
            EVIDENCE_RULES if persona is not None else None,
            safety_notes_block,
        ]

        # `system` is the caller-supplied override, which on the knowledge
        # path carries the retrieved document excerpts — different for
        # every question, so it belongs here rather than in the stable half.
        # What the team knows that TM1 cannot say — approved memories only,
        # never the assistant's unapproved proposals.
        memory_context = await engineering_memory_service.prompt_block(
            db, organization_id, [c.id for c in reachable]
        )

        volatile_parts = [
            connection_context,
            memory_context,
            # The active task: per turn, so it belongs in the uncached half.
            task_context,
            # What this deployment lets the assistant do to TM1 (readwrite /
            # readonly); nothing for the governed default. Read per request
            # so an operator's change needs no restart.
            MODE_CONTEXT.get(settings.TM1_MODE),
            system,
        ]

        stable = "\n\n".join(part for part in stable_parts if part)
        volatile = "\n\n".join(part for part in volatile_parts if part)

        return stable or None, volatile or None

    def _prepare_user_message(
        self,
        message: str,
        attachments: list[AttachmentInput] | None,
    ) -> tuple[str, str, list[Attachment]]:
        """Returns (content_for_ai, content_to_persist, native_attachments).

        Images/PDFs are sent to Claude natively (real vision/document
        understanding) but their binary is never persisted to AIMessage —
        only a filename marker is, keeping conversation history a plain
        text log. DOCX text IS persisted (it's just text, no bloat
        concern) since it's folded directly into the message content.
        """

        if not attachments:
            return message, message, []

        native_attachments, extracted_text = process_attachments(attachments)

        content_for_ai = (
            f"{message}\n\n{extracted_text}" if message and extracted_text else
            extracted_text or message
        )

        content_to_persist = content_for_ai

        if native_attachments:
            marker = ", ".join(a.filename for a in native_attachments)
            content_to_persist = f"{content_to_persist}\n\n[Attached: {marker}]"

        return content_for_ai, content_to_persist, native_attachments

    async def _record_tool_execution(
        self,
        db: AsyncSession,
        *,
        conversation_id: uuid.UUID,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        tool_name: str,
        arguments: dict,
        status: str,
        result_summary: str | None,
        duration_ms: int,
        error_message: str | None,
        agent: str | None = None,
    ) -> None:

        await ai_tool_execution_repository.create(
            db,
            AIToolExecution(
                conversation_id=conversation_id,
                organization_id=organization_id,
                user_id=user_id,
                tool_name=tool_name,
                arguments=arguments,
                status=status,
                result_summary=result_summary,
                duration_ms=duration_ms,
                error_message=error_message,
                # Which specialist asked, and which HTTP request — so one
                # audit row leads to every log line of the same turn.
                agent=agent,
                request_id=current_request_id(),
            ),
        )

    async def _execute_tool_call(
        self,
        db: AsyncSession,
        tool_call: ToolCall,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        conversation_id: uuid.UUID,
        allowed_tools: list[str] | None = None,
        agent: str | None = None,
    ) -> ToolResult:

        start = time.monotonic()

        if allowed_tools is not None and tool_call.name not in allowed_tools:
            error_message = (
                f"Tool '{tool_call.name}' is not available to this agent."
            )

            await self._record_tool_execution(
                db,
                conversation_id=conversation_id,
                organization_id=organization_id,
                user_id=user_id,
                tool_name=tool_call.name,
                arguments=tool_call.input,
                status="error",
                result_summary=None,
                duration_ms=int((time.monotonic() - start) * 1000),
                error_message=error_message,
                agent=agent,
            )

            return ToolResult(
                tool_call_id=tool_call.id,
                content=error_message,
                is_error=True,
            )

        tool = get_tool(tool_call.name)

        if tool is None:
            error_message = f"Unknown tool: {tool_call.name}"

            await self._record_tool_execution(
                db,
                conversation_id=conversation_id,
                organization_id=organization_id,
                user_id=user_id,
                tool_name=tool_call.name,
                arguments=tool_call.input,
                status="error",
                result_summary=None,
                duration_ms=int((time.monotonic() - start) * 1000),
                error_message=error_message,
                agent=agent,
            )

            return ToolResult(
                tool_call_id=tool_call.id,
                content=error_message,
                is_error=True,
            )

        try:
            # The model chooses connection_id, so it is never trusted: the
            # connection must be one this user may use before the tool runs,
            # loads credentials or touches TM1. Several tools read the
            # dependency map by id without loading the connection, so this
            # is the check that covers all of them.
            requested_connection = (tool_call.input or {}).get("connection_id")
            if requested_connection:
                try:
                    requested_uuid = uuid.UUID(str(requested_connection))
                except ValueError:
                    requested_uuid = None
                if requested_uuid is not None:
                    await tm1_integration_service.get_connection(
                        db, requested_uuid, organization_id, user_id=user_id
                    )

            extra = {"conversation_id": conversation_id} if getattr(tool, "needs_conversation", False) else {}
            result = await tool.execute(
                db,
                organization_id=organization_id,
                user_id=user_id,
                **{**tool_call.input, **extra},
            )
        except AppException as exc:
            await self._record_tool_execution(
                db,
                conversation_id=conversation_id,
                organization_id=organization_id,
                user_id=user_id,
                tool_name=tool_call.name,
                arguments=tool_call.input,
                status=_outcome_status(exc),
                result_summary=None,
                duration_ms=int((time.monotonic() - start) * 1000),
                error_message=exc.message,
                agent=agent,
            )

            return ToolResult(
                tool_call_id=tool_call.id,
                content=exc.message,
                is_error=True,
            )
        except Exception as exc:  # noqa: BLE001
            # A tool raising something that is not an AppException used to
            # escape this handler and take the whole conversation turn
            # with it — the user got a 500 instead of an answer.
            #
            # The common case is not exotic: 18 of 24 tools parse a
            # model-supplied connection_id with uuid.UUID(), and a model
            # passing a connection *name* ("pa trial") rather than its id
            # raises ValueError. That is a mistake the model can fix by
            # itself, given the chance.
            #
            # So it is caught, recorded, and handed back as a tool error.
            # The model sees what went wrong and retries; the turn
            # survives.
            await self._record_tool_execution(
                db,
                conversation_id=conversation_id,
                organization_id=organization_id,
                user_id=user_id,
                tool_name=tool_call.name,
                arguments=tool_call.input,
                status="error",
                result_summary=None,
                duration_ms=int((time.monotonic() - start) * 1000),
                # Type name only. An arbitrary exception message can carry
                # a connection string, a path, or a TM1 credential, and
                # this row is shown in the monitoring UI.
                error_message=f"{type(exc).__name__}",
                agent=agent,
            )

            app_logger.error(
                f"Tool '{tool_call.name}' raised {type(exc).__name__} "
                f"(organization_id={organization_id})"
            )

            return ToolResult(
                tool_call_id=tool_call.id,
                content=(
                    f"The '{tool_call.name}' tool failed because an argument "
                    "was not valid. Check that connection_id is one of the "
                    "connection ids listed in the system context (a UUID, "
                    "not a connection name), and that every required "
                    "argument is present."
                ),
                is_error=True,
            )

        await self._record_tool_execution(
            db,
            conversation_id=conversation_id,
            organization_id=organization_id,
            user_id=user_id,
            tool_name=tool_call.name,
            arguments=tool_call.input,
            status="success",
            result_summary=_summarise_result(result),
            duration_ms=int((time.monotonic() - start) * 1000),
            error_message=None,
            agent=agent,
        )

        await self._fold_into_task(db, conversation_id, user_id, tool_call, result)

        return ToolResult(
            tool_call_id=tool_call.id,
            content=result,
            is_error=False,
        )

    async def _fold_into_task(self, db, conversation_id, user_id, tool_call: ToolCall, result: str) -> None:
        """Add what a tool call touched to the conversation's task. Never
        allowed to fail the turn: in a savepoint, and errors are logged."""

        try:
            async with db.begin_nested():
                conversation = await db.get(AIConversation, conversation_id)
                task = await task_memory_service.current(db, conversation) if conversation else None
                await task_memory_service.record_tool(
                    db, task, user_id, name=tool_call.name, arguments=tool_call.input, result=result, ok=True,
                )
        except Exception:  # noqa: BLE001
            app_logger.opt(exception=True).warning(f"Task memory not updated after {tool_call.name}")

    async def _task_for_turn(self, db, conversation, user_id, message, *, persona, connection_id, enable_tools,
                             task_id, new_task):
        """The task this turn continues or starts, and its prompt block."""

        started = time.monotonic()
        task = await task_memory_service.begin_turn(
            db, conversation, user_id, message,
            agent=persona.name if persona is not None else None,
            connection_id=connection_id, tools=enable_tools, new_task=new_task, task_id=task_id,
        )
        if task is not None:
            await task_memory_service.refresh_actions(db, task, user_id)
        block = await task_memory_service.prompt_block(db, task)
        app_logger.info(
            f"task_context ms={int((time.monotonic() - started) * 1000)} "
            f"chars={len(block or '')} task={getattr(task, 'id', None)}"
        )
        return task, block

    @staticmethod
    def _task_ref(task) -> dict | None:
        return None if task is None else {"id": str(task.id), "title": task.title, "status": task.status}

    async def _run_tool_loop(
        self,
        db: AsyncSession,
        *,
        provider: AIProvider,
        history: list[ChatMessage],
        model: str,
        system: str | None,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        conversation_id: uuid.UUID,
        system_context: str | None = None,
        allowed_tools: list[str] | None = None,
        max_rounds: int = MAX_TOOL_ROUNDS,
        agent: str | None = None,
    ) -> tuple[ChatResponse, Usage]:

        available_tools = _tools_for_mode(list_tools())

        if allowed_tools is not None:
            available_tools = [
                tool for tool in available_tools if tool.name in allowed_tools
            ]

        tools = [tool.to_definition() for tool in available_tools]
        total_input_tokens = 0
        total_output_tokens = 0
        total_cache_creation = 0
        total_cache_read = 0
        response: ChatResponse | None = None
        # What the model wrote in every round, not only the last: code it
        # writes before checking it with a tool is part of the answer. Only
        # the last round was kept, so a TI process written and then checked
        # vanished from the reply (found by the live accuracy run).
        earlier_text: list[str] = []
        started = time.monotonic()
        answered = False

        for round_index in range(max_rounds):
            if round_index and _out_of_tool_time(started):
                break

            request = ChatRequest(
                messages=history,
                model=model,
                system=system,
                system_context=system_context,
                tools=tools,
            )
            await _release_db(db)
            response = await provider.chat(request)

            total_input_tokens += response.usage.input_tokens
            total_output_tokens += response.usage.output_tokens
            total_cache_creation += response.usage.cache_creation_input_tokens
            total_cache_read += response.usage.cache_read_input_tokens

            if response.stop_reason != "tool_use" or not response.tool_calls:
                response.content = _annotate_incomplete(
                    response.content,
                    response.stop_reason,
                )
                answered = True
                break

            if (response.content or "").strip():
                earlier_text.append(response.content.strip())

            history.append(
                ChatMessage(
                    role="assistant",
                    content=response.content,
                    tool_calls=response.tool_calls,
                )
            )

            tool_results = [
                await self._execute_tool_call(
                    db,
                    tool_call,
                    organization_id=organization_id,
                    user_id=user_id,
                    conversation_id=conversation_id,
                    allowed_tools=allowed_tools,
                    agent=agent,
                )
                for tool_call in response.tool_calls
            ]

            history.append(
                ChatMessage(
                    role="user",
                    content="",
                    tool_results=tool_results,
                )
            )

        if not answered:
            # The budget (rounds or time) ran out while the model still wanted tools. Without
            # this branch the loop simply ended and whatever half-sentence the
            # model last emitted became the answer — a TI request that spent
            # every round verifying functions returned "Now let me validate the
            # code I intend to give you." and nothing else.
            #
            # One more call with no tools forces a real answer out of what was
            # already gathered, and the nudge makes the model say that its
            # checking was cut short rather than implying it finished.
            history.append(
                ChatMessage(role="user", content=_TOOL_BUDGET_EXHAUSTED)
            )

            request = ChatRequest(
                messages=history,
                model=model,
                system=system,
                system_context=system_context,
                tools=tools,
                tool_choice="none",
            )
            await _release_db(db)
            response = await provider.chat(request)

            total_input_tokens += response.usage.input_tokens
            total_output_tokens += response.usage.output_tokens
            total_cache_creation += response.usage.cache_creation_input_tokens
            total_cache_read += response.usage.cache_read_input_tokens

        if earlier_text:
            response.content = "\n\n".join([*earlier_text, response.content or ""]).strip()

        return response, Usage(
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_creation_input_tokens=total_cache_creation,
            cache_read_input_tokens=total_cache_read,
        )

    # Sessions for writes that must outlive the request — see
    # _record_interrupted_turn. Resolved on first use so importing this
    # module never builds an engine; tests substitute their own.
    _session_factory = None

    def _new_session(self) -> AsyncSession:
        if self._session_factory is None:
            from src.database.session import AsyncSessionLocal

            self._session_factory = AsyncSessionLocal

        return self._session_factory()

    async def _record_interrupted_turn(
        self,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        conversation_id: uuid.UUID,
        model: str,
        content: str,
        usage: Usage,
        latency_ms: int,
        ip_address: str | None,
        user_agent: str | None,
    ) -> None:
        """Persist what a turn produced and consumed when it did not reach
        `done`: the client closed the stream, or the provider or a tool
        failed part-way.

        The tokens were spent either way. Without this, a client that
        closes the stream just before the final event is never charged for
        anything — unmetered use of a metered quota — and the answer the
        person watched arrive is gone from the conversation on reload.

        Writes through its own session: the request's session is being
        torn down by the disconnect that brought us here, and this write
        must not depend on it. A failure here is logged, never raised —
        there is nobody left to send it to.
        """

        try:
            async with self._new_session() as session:
                message_id = None

                if content:
                    assistant_message = await ai_message_repository.create(
                        session,
                        AIMessage(
                            conversation_id=conversation_id,
                            role="assistant",
                            content=content,
                        ),
                    )
                    message_id = assistant_message.id

                await ai_usage_repository.create(
                    session,
                    AIUsage(
                        conversation_id=conversation_id,
                        message_id=message_id,
                        organization_id=organization_id,
                        user_id=user_id,
                        provider="anthropic",
                        model=model,
                        prompt_tokens=usage.input_tokens,
                        completion_tokens=usage.output_tokens,
                        total_tokens=(
                            usage.input_tokens
                            + usage.cache_creation_input_tokens
                            + usage.cache_read_input_tokens
                            + usage.output_tokens
                        ),
                        cache_creation_tokens=usage.cache_creation_input_tokens,
                        cache_read_tokens=usage.cache_read_input_tokens,
                        estimated_cost_usd=estimate_cost(model, usage),
                        latency_ms=latency_ms,
                    ),
                )

                await audit_service.log(
                    session,
                    organization_id=organization_id,
                    user_id=user_id,
                    action="chat_stream_interrupted",
                    entity="AIConversation",
                    entity_id=conversation_id,
                    new_values={
                        "model": model,
                        "total_tokens": usage.input_tokens + usage.output_tokens,
                    },
                    ip_address=ip_address,
                    user_agent=user_agent,
                )

                await session.commit()
        except Exception:
            app_logger.exception(
                "Could not record the usage of an interrupted chat turn "
                f"(conversation {conversation_id})"
            )

    async def _check_usage_quota(
        self,
        db: AsyncSession,
        organization_id: uuid.UUID,
    ) -> None:

        # The ceiling comes from the organization's plan; the deployment-wide
        # setting is the fallback for plans that are themselves unlimited, so
        # an operator can still cap an unmetered plan.
        #
        # A missing organization resolves to the default plan's limit, not to
        # unlimited: an absent row means corrupted or deleted state, and the
        # expensive failure mode is granting uncapped AI spend to something we
        # cannot identify.
        organization = await organization_repository.get_by_id(
            db, organization_id
        )

        limit = monthly_token_limit_for(
            organization.plan if organization else None,
            deployment_limit=settings.AI_MONTHLY_TOKEN_LIMIT,
        )

        if limit is None:
            return

        now = datetime.now(timezone.utc)
        start_of_month = now.replace(
            day=1, hour=0, minute=0, second=0, microsecond=0
        )

        total_tokens = await ai_usage_repository.get_total_tokens_since(
            db, organization_id, start_of_month
        )

        # Turns still running have consumed tokens that are not yet in the
        # ledger; each is assumed to cost AI_QUOTA_RESERVATION_TOKENS until
        # it reports.
        reserved = (
            _inflight_turns(organization_id) * settings.AI_QUOTA_RESERVATION_TOKENS
        )

        if total_tokens + reserved >= limit:
            raise QuotaExceededException(
                "Monthly AI usage quota exceeded for this organization."
            )

    async def _route(
        self,
        db: AsyncSession,
        organization_id: uuid.UUID,
        model: str | None,
        agent: str | None,
        connection_id: uuid.UUID | None,
        attachments: list[AttachmentInput] | None,
    ) -> RouteDecision:
        """The model for this turn (src/ai/routing.py), from what the
        person chose, the agent, and the environment of the TM1 server."""

        environment = None
        if connection_id is not None:
            try:
                connection = await tm1_integration_service.get_connection(
                    db, connection_id, organization_id
                )
                environment = getattr(connection, "environment", None)
            except NotFoundException:
                environment = None

        # Inline attachments only: an uploaded file's size is not known here.
        attachment_chars = sum(len(a.data or "") for a in attachments or [])

        return decide_route(
            model, agent=agent, environment=environment, attachment_chars=attachment_chars
        )

    async def chat(
        self,
        db: AsyncSession,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        message: str,
        conversation_id: uuid.UUID | None = None,
        model: str | None = None,
        system: str | None = None,
        enable_tools: bool = False,
        agent: str | None = None,
        attachments: list[AttachmentInput] | None = None,
        connection_id: uuid.UUID | None = None,
        ip_address: str | None = None,
        user_agent: str | None = None,
        task_id: uuid.UUID | None = None,
        new_task: bool = False,
    ) -> ChatResult:

        route = await self._route(db, organization_id, model, agent, connection_id, attachments)
        resolved_model = route.model

        await self._check_usage_quota(db, organization_id)

        _begin_turn(organization_id)

        try:
            return await self._chat_turn(
                db,
                organization_id=organization_id,
                user_id=user_id,
                message=message,
                conversation_id=conversation_id,
                resolved_model=resolved_model,
                route=route,
                system=system,
                enable_tools=enable_tools,
                agent=agent,
                attachments=attachments,
                connection_id=connection_id,
                ip_address=ip_address,
                user_agent=user_agent,
                task_id=task_id,
                new_task=new_task,
            )
        finally:
            _end_turn(organization_id)

    async def _chat_turn(
        self,
        db: AsyncSession,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        message: str,
        conversation_id: uuid.UUID | None,
        resolved_model: str,
        route: RouteDecision | None = None,
        system: str | None,
        enable_tools: bool,
        agent: str | None,
        attachments: list[AttachmentInput] | None,
        connection_id: uuid.UUID | None,
        ip_address: str | None,
        user_agent: str | None,
        task_id: uuid.UUID | None = None,
        new_task: bool = False,
    ) -> ChatResult:

        persona: AgentPersona | None = None

        # A caller asking for tools without naming an agent wants the full
        # toolset; plain chat (neither) gets the connection-free subset.
        caller_requested_all_tools = enable_tools

        if agent is not None:
            persona = get_agent(agent)

            if persona is None:
                raise ValidationException(f"Unknown agent: {agent}")

            enable_tools = True

        conversation = await self._get_or_create_conversation(
            db,
            organization_id,
            user_id,
            conversation_id,
            message,
        )

        content_for_ai, content_to_persist, native_attachments = (
            self._prepare_user_message(message, attachments)
        )

        history = await self._build_history(db, conversation)
        history.append(
            ChatMessage(
                role="user",
                content=content_for_ai,
                attachments=native_attachments or None,
            )
        )

        await ai_message_repository.create(
            db,
            AIMessage(
                conversation_id=conversation.id,
                role="user",
                content=content_to_persist,
            ),
        )

        task, task_context = await self._task_for_turn(
            db, conversation, user_id, message, persona=persona, connection_id=connection_id,
            enable_tools=enable_tools, task_id=task_id, new_task=new_task,
        )

        # Retries once on the neighbouring tier if the model is overloaded
        # before it says anything (src/ai/routing.py).
        provider = FallbackProvider(
            get_provider("anthropic"),
            resolved_model,
            route.fallback_model if route else None,
        )

        start = time.monotonic()

        tool_system, tool_system_context = (
            await self._build_tool_system_prompt(
                db,
                organization_id,
                _base_system(system, persona, caller_requested_all_tools),
                persona,
                connection_id,
                task_context,
            )
        )
        response, usage = await self._run_tool_loop(
            db,
            provider=provider,
            history=history,
            model=resolved_model,
            system=tool_system,
            system_context=tool_system_context,
            organization_id=organization_id,
            user_id=user_id,
            conversation_id=conversation.id,
            allowed_tools=_resolve_allowed_tools(
                persona, caller_requested_all_tools
            ),
            max_rounds=_resolve_max_tool_rounds(persona),
            agent=persona.name if persona is not None else None,
        )

        latency_ms = int((time.monotonic() - start) * 1000)

        assistant_message = await ai_message_repository.create(
            db,
            AIMessage(
                conversation_id=conversation.id,
                role="assistant",
                content=response.content,
            ),
        )

        cost = estimate_cost(provider.model_used, usage)

        await ai_usage_repository.create(
            db,
            AIUsage(
                conversation_id=conversation.id,
                message_id=assistant_message.id,
                organization_id=organization_id,
                user_id=user_id,
                provider="anthropic",
                model=provider.model_used,
                prompt_tokens=usage.input_tokens,
                completion_tokens=usage.output_tokens,
                # Cached prompt tokens are billed but are not part of
                # input_tokens, so total_tokens has to add them back or
                # the recorded prompt size shrinks as caching improves.
                total_tokens=(
                    usage.input_tokens
                    + usage.cache_creation_input_tokens
                    + usage.cache_read_input_tokens
                    + usage.output_tokens
                ),
                cache_creation_tokens=usage.cache_creation_input_tokens,
                cache_read_tokens=usage.cache_read_input_tokens,
                estimated_cost_usd=cost,
                latency_ms=latency_ms,
                agent=persona.name if persona is not None else None,
                tier=route.tier if route else None,
                route_reason=(route.reason[:200] if route else None),
                fell_back=provider.fell_back,
            ),
        )

        await audit_service.log(
            db,
            organization_id=organization_id,
            user_id=user_id,
            action="chat",
            entity="AIConversation",
            entity_id=conversation.id,
            new_values={
                "model": resolved_model,
                "total_tokens": usage.input_tokens + usage.output_tokens,
            },
            ip_address=ip_address,
            user_agent=user_agent,
        )

        await task_memory_service.end_turn(db, task, user_id, response.content)

        return ChatResult(
            conversation_id=conversation.id,
            message_id=assistant_message.id,
            content=response.content,
            model=provider.model_used,
            usage=usage,
            estimated_cost_usd=cost,
            task=self._task_ref(task),
        )

    async def stream_chat(
        self,
        db: AsyncSession,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        message: str,
        conversation_id: uuid.UUID | None = None,
        model: str | None = None,
        system: str | None = None,
        enable_tools: bool = False,
        agent: str | None = None,
        attachments: list[AttachmentInput] | None = None,
        connection_id: uuid.UUID | None = None,
        ip_address: str | None = None,
        user_agent: str | None = None,
        task_id: uuid.UUID | None = None,
        new_task: bool = False,
    ) -> AsyncIterator[OrchestratedStreamEvent]:

        route = await self._route(db, organization_id, model, agent, connection_id, attachments)
        resolved_model = route.model

        await self._check_usage_quota(db, organization_id)

        _begin_turn(organization_id)

        try:
            async for event in self._stream_turn(
                db,
                organization_id=organization_id,
                user_id=user_id,
                message=message,
                conversation_id=conversation_id,
                resolved_model=resolved_model,
                route=route,
                system=system,
                enable_tools=enable_tools,
                agent=agent,
                attachments=attachments,
                connection_id=connection_id,
                ip_address=ip_address,
                user_agent=user_agent,
                task_id=task_id,
                new_task=new_task,
            ):
                yield event
        finally:
            _end_turn(organization_id)

    async def _stream_turn(
        self,
        db: AsyncSession,
        *,
        organization_id: uuid.UUID,
        user_id: uuid.UUID,
        message: str,
        conversation_id: uuid.UUID | None,
        resolved_model: str,
        route: RouteDecision | None = None,
        system: str | None,
        enable_tools: bool,
        agent: str | None,
        attachments: list[AttachmentInput] | None,
        connection_id: uuid.UUID | None,
        ip_address: str | None,
        user_agent: str | None,
        task_id: uuid.UUID | None = None,
        new_task: bool = False,
    ) -> AsyncIterator[OrchestratedStreamEvent]:

        persona: AgentPersona | None = None

        # A caller asking for tools without naming an agent wants the full
        # toolset; plain chat (neither) gets the connection-free subset.
        caller_requested_all_tools = enable_tools

        if agent is not None:
            persona = get_agent(agent)

            if persona is None:
                raise ValidationException(f"Unknown agent: {agent}")

            enable_tools = True

        conversation = await self._get_or_create_conversation(
            db,
            organization_id,
            user_id,
            conversation_id,
            message,
        )

        content_for_ai, content_to_persist, native_attachments = (
            self._prepare_user_message(message, attachments)
        )

        history = await self._build_history(db, conversation)
        history.append(
            ChatMessage(
                role="user",
                content=content_for_ai,
                attachments=native_attachments or None,
            )
        )

        await ai_message_repository.create(
            db,
            AIMessage(
                conversation_id=conversation.id,
                role="user",
                content=content_to_persist,
            ),
        )

        task, task_context = await self._task_for_turn(
            db, conversation, user_id, message, persona=persona, connection_id=connection_id,
            enable_tools=enable_tools, task_id=task_id, new_task=new_task,
        )

        yield OrchestratedStreamEvent(type="start", conversation_id=conversation.id, task=self._task_ref(task))

        # Which model answers and why, before the first word.
        if route is not None:
            yield OrchestratedStreamEvent(type="route", route=route.as_dict())

        # Retries once on the neighbouring tier if the model is overloaded
        # before it says anything (src/ai/routing.py).
        provider = FallbackProvider(
            get_provider("anthropic"),
            resolved_model,
            route.fallback_model if route else None,
        )

        tools: list[ToolDefinition] | None = None
        allowed_tools: list[str] | None = None

        resolved_system, resolved_system_context = (
            await self._build_tool_system_prompt(
                db,
                organization_id,
                _base_system(system, persona, caller_requested_all_tools),
                persona,
                connection_id,
                task_context,
            )
        )

        # Plain chat is restricted to the tools that work with no TM1
        # connection, so a brand-new organization is useful immediately.
        allowed_tools = _resolve_allowed_tools(
            persona, caller_requested_all_tools
        )

        available_tools = _tools_for_mode(
            list_tools()
            if allowed_tools is None
            else [tool for tool in list_tools() if tool.name in allowed_tools]
        )

        tools = [tool.to_definition() for tool in available_tools]

        total_input_tokens = 0
        total_output_tokens = 0
        total_cache_creation = 0
        total_cache_read = 0
        final_content_parts: list[str] = []

        # For a turn that does not reach `done` (see the finally below):
        # everything that streamed, the text of the round in progress, and
        # the last usage the provider reported.
        streamed_text: list[str] = []
        in_flight_text: list[str] = []
        last_round_usage: Usage | None = None
        round_in_flight = False
        completed = False

        start = time.monotonic()

        max_rounds = _resolve_max_tool_rounds(persona)

        try:
            answered = False

            for round_index in range(max_rounds):
                if round_index and _out_of_tool_time(start):
                    break

                round_content_parts: list[str] = []
                round_usage: Usage | None = None
                round_tool_calls: list[ToolCall] | None = None
                round_stop_reason: str | None = None

                request = ChatRequest(
                    messages=history,
                    model=resolved_model,
                    system=resolved_system,
                    system_context=resolved_system_context,
                    tools=tools,
                )

                await _release_db(db)

                in_flight_text.clear()
                round_in_flight = True

                async for event in provider.stream_chat(request):
                    if event.type == "text_delta":
                        round_content_parts.append(event.text or "")
                        streamed_text.append(event.text or "")
                        in_flight_text.append(event.text or "")

                        yield OrchestratedStreamEvent(
                            type="text_delta",
                            text=event.text,
                        )
                    elif event.type == "message_stop":
                        round_usage = event.usage
                        round_tool_calls = event.tool_calls
                        round_stop_reason = event.stop_reason

                round_in_flight = False

                if round_usage is not None:
                    total_input_tokens += round_usage.input_tokens
                    total_output_tokens += round_usage.output_tokens
                    total_cache_creation += round_usage.cache_creation_input_tokens
                    total_cache_read += round_usage.cache_read_input_tokens
                    last_round_usage = round_usage

                # Every round's text, as it streamed to the screen: replacing
                # it each round saved only the last, so code written before a
                # tool call vanished when the conversation was reopened.
                final_content_parts = final_content_parts + round_content_parts

                if (
                    not enable_tools
                    or round_stop_reason != "tool_use"
                    or not round_tool_calls
                ):
                    # A reply cut at max_tokens or declined by the safety
                    # system ends like any other; the streamed path showed
                    # it as a silent half answer or an empty bubble.
                    notice = _STOP_REASON_NOTICES.get(round_stop_reason or "")
                    if notice:
                        if not "".join(final_content_parts).strip():
                            notice = notice.lstrip()
                        final_content_parts = final_content_parts + [notice]
                        streamed_text.append(notice)
                        yield OrchestratedStreamEvent(type="text_delta", text=notice)
                    answered = True
                    break

                history.append(
                    ChatMessage(
                        role="assistant",
                        content="".join(round_content_parts),
                        tool_calls=round_tool_calls,
                    )
                )

                tool_results: list[ToolResult] = []

                for tool_call in round_tool_calls:
                    called_at = time.monotonic()
                    result = await self._execute_tool_call(
                        db,
                        tool_call,
                        organization_id=organization_id,
                        user_id=user_id,
                        conversation_id=conversation.id,
                        allowed_tools=allowed_tools,
                        agent=persona.name if persona is not None else None,
                    )
                    tool_results.append(result)

                    yield OrchestratedStreamEvent(
                        type="tool_call",
                        tool_name=tool_call.name,
                        tool_status="error" if result.is_error else "success",
                        **_tool_call_details(
                            tool_call,
                            int((time.monotonic() - called_at) * 1000),
                        ),
                    )

                history.append(
                    ChatMessage(
                        role="user",
                        content="",
                        tool_results=tool_results,
                    )
                )

            if not answered:
                # Budget (rounds or time) exhausted with the model still asking for tools. See the
                # note on the same branch in _run_tool_loop: without this the user
                # is left with the last partial sentence and no answer.
                history.append(
                    ChatMessage(role="user", content=_TOOL_BUDGET_EXHAUSTED)
                )

                request = ChatRequest(
                    messages=history,
                    model=resolved_model,
                    system=resolved_system,
                    system_context=resolved_system_context,
                    tools=tools,
                    tool_choice="none",
                )

                await _release_db(db)

                final_parts: list[str] = []

                in_flight_text.clear()
                round_in_flight = True

                async for event in provider.stream_chat(request):
                    if event.type == "text_delta":
                        final_parts.append(event.text or "")
                        streamed_text.append(event.text or "")
                        in_flight_text.append(event.text or "")

                        yield OrchestratedStreamEvent(
                            type="text_delta",
                            text=event.text,
                        )
                    elif event.type == "message_stop" and event.usage is not None:
                        total_input_tokens += event.usage.input_tokens
                        total_output_tokens += event.usage.output_tokens
                        total_cache_creation += event.usage.cache_creation_input_tokens
                        total_cache_read += event.usage.cache_read_input_tokens
                        last_round_usage = event.usage

                round_in_flight = False

                # Appended, not replaced: the narration already streamed to the
                # user's screen, and dropping it here would make the persisted
                # conversation disagree with what they watched arrive.
                final_content_parts = final_content_parts + final_parts

            completed = True
        finally:
            if not completed:
                # The provider reported nothing for the round that was cut
                # off, so it is charged an estimate: the prompt was the
                # same size as the last round's (it only grows), the
                # answer is what streamed before the cut.
                if round_in_flight:
                    if last_round_usage is not None:
                        estimated_input = (
                            last_round_usage.input_tokens
                            + last_round_usage.cache_creation_input_tokens
                            + last_round_usage.cache_read_input_tokens
                        )
                    else:
                        estimated_input = _estimate_tokens(
                            (resolved_system or "")
                            + (resolved_system_context or "")
                            + "".join(m.content or "" for m in history)
                        )

                    total_input_tokens += estimated_input
                    total_output_tokens += _estimate_tokens("".join(in_flight_text))

                # Shielded: the cancellation that brought us here must not
                # also cancel the write that accounts for it.
                await asyncio.shield(
                    self._record_interrupted_turn(
                        organization_id=organization_id,
                        user_id=user_id,
                        conversation_id=conversation.id,
                        model=provider.model_used,
                        content="".join(streamed_text),
                        usage=Usage(
                            input_tokens=total_input_tokens,
                            output_tokens=total_output_tokens,
                            cache_creation_input_tokens=total_cache_creation,
                            cache_read_input_tokens=total_cache_read,
                        ),
                        latency_ms=int((time.monotonic() - start) * 1000),
                        ip_address=ip_address,
                        user_agent=user_agent,
                    )
                )

        latency_ms = int((time.monotonic() - start) * 1000)

        assistant_message = await ai_message_repository.create(
            db,
            AIMessage(
                conversation_id=conversation.id,
                role="assistant",
                content="".join(final_content_parts),
            ),
        )

        usage = Usage(
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_creation_input_tokens=total_cache_creation,
            cache_read_input_tokens=total_cache_read,
        )
        cost = estimate_cost(provider.model_used, usage)

        await ai_usage_repository.create(
            db,
            AIUsage(
                conversation_id=conversation.id,
                message_id=assistant_message.id,
                organization_id=organization_id,
                user_id=user_id,
                provider="anthropic",
                model=provider.model_used,
                prompt_tokens=usage.input_tokens,
                completion_tokens=usage.output_tokens,
                total_tokens=(
                    usage.input_tokens
                    + usage.cache_creation_input_tokens
                    + usage.cache_read_input_tokens
                    + usage.output_tokens
                ),
                cache_creation_tokens=usage.cache_creation_input_tokens,
                cache_read_tokens=usage.cache_read_input_tokens,
                estimated_cost_usd=cost,
                latency_ms=latency_ms,
                agent=persona.name if persona is not None else None,
                tier=route.tier if route else None,
                route_reason=(route.reason[:200] if route else None),
                fell_back=provider.fell_back,
            ),
        )

        await audit_service.log(
            db,
            organization_id=organization_id,
            user_id=user_id,
            action="chat_stream",
            entity="AIConversation",
            entity_id=conversation.id,
            new_values={
                "model": resolved_model,
                "total_tokens": usage.input_tokens + usage.output_tokens,
            },
            ip_address=ip_address,
            user_agent=user_agent,
        )

        await task_memory_service.end_turn(db, task, user_id, "".join(final_content_parts))

        yield OrchestratedStreamEvent(
            type="done",
            conversation_id=conversation.id,
            message_id=assistant_message.id,
            task=self._task_ref(task),
            usage=usage,
            estimated_cost_usd=float(cost),
            route=(
                {**route.as_dict(), "model": provider.model_used, "fell_back": provider.fell_back}
                if route
                else None
            ),
        )


ai_orchestrator = AIOrchestrator()
