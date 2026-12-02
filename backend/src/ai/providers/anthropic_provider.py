from __future__ import annotations

from collections.abc import AsyncIterator

from src.ai.exceptions import (
    AIProviderAuthenticationError,
    AIProviderError,
    AIProviderRateLimitError,
)
from src.ai.providers.base import AIProvider
from src.ai.schemas import (
    ChatRequest,
    ChatResponse,
    StreamEvent,
    ToolCall,
    ToolDefinition,
    Usage,
)
from src.core.config import settings



def _anthropic():
    """The SDK, imported on first use.

    Importing it costs a few seconds on the free instance's CPU, and it
    is paid at every cold start whether or not a request needs it. The
    module is cached by Python after the first call.
    """

    import anthropic as sdk

    return sdk


def _usage_from(usage) -> Usage:
    """Map provider usage, including the cache counters.

    getattr-with-default because the cache fields are absent on older SDK
    response shapes and on the fakes used in tests; a missing counter
    should read as "no cache activity", not raise.
    """

    return Usage(
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        cache_creation_input_tokens=(
            getattr(usage, "cache_creation_input_tokens", 0) or 0
        ),
        cache_read_input_tokens=(
            getattr(usage, "cache_read_input_tokens", 0) or 0
        ),
    )


_CACHE_CONTROL = {"type": "ephemeral"}

# The API allows 4 cache breakpoints per request. One is spent on the
# stable system block (which also covers the tool schemas rendered ahead
# of it), leaving three for the conversation.
_MAX_MESSAGE_BREAKPOINTS = 3

# A breakpoint only looks back 20 content blocks for an existing cache
# entry. One agent round appends an assistant message (text + N tool_use)
# and a user message (N tool_result), so a five-round loop can put 30+
# blocks between turns — far enough that a single trailing breakpoint
# would find nothing and silently miss. Rolling markers keep every
# breakpoint within reach of the one before it.
_LOOKBACK_BLOCKS = 15


# Models that take neither adaptive thinking nor the effort parameter: the
# API rejects the whole request ("adaptive thinking is not supported on this
# model", "This model does not support the effort parameter"). AUTO routing
# sends documentation questions and plain chat to the fast tier, Haiku, so
# with Haiku allowed those chats failed outright. Found by the live accuracy
# run, 2026-10-06; both answers confirmed against the API.
_NO_REASONING_SETTINGS = ("claude-haiku-4-",)


def _reasoning_kwargs(model: str | None = None) -> dict:
    """Thinking and effort settings for a request.

    Omitting `thinking` does NOT give adaptive thinking — it gives no
    thinking at all. This provider omitted it, so every agent turn ran
    with reasoning switched off: the model planned a multi-step TM1 task,
    chose tools and wrote TI in a single forward pass. Turning it on is
    the largest single quality lever available here.

    `effort` is the cost dial that comes with it. It is nested inside
    output_config, not a top-level argument.
    """

    if model and model.startswith(_NO_REASONING_SETTINGS):
        return {}

    if not settings.AI_THINKING_ENABLED:
        # Still send effort: it governs overall token spend, not just
        # reasoning depth, so it remains meaningful with thinking off.
        return {"output_config": {"effort": settings.AI_EFFORT}}

    return {
        "thinking": {
            "type": "adaptive",
            "display": settings.AI_THINKING_DISPLAY,
        },
        "output_config": {"effort": settings.AI_EFFORT},
    }


# Models whose safety classifiers can decline a request (stop_reason
# "refusal"). With server-side fallback the API retries a declined request
# on a model suited to its refusal category instead of returning nothing.
_SERVER_FALLBACK_PREFIXES = ("claude-fable-5-", "claude-opus-5-5", "claude-sonnet-5-5")
_SERVER_FALLBACK_BETA = "server-side-fallback-2026-07-01"


def _fallback_kwargs(model: str | None) -> dict:
    if not model or not model.startswith(_SERVER_FALLBACK_PREFIXES):
        return {}
    return {
        "extra_headers": {"anthropic-beta": _SERVER_FALLBACK_BETA},
        "extra_body": {"fallbacks": "default"},
    }


def _tool_choice_kwargs(request: ChatRequest) -> dict:
    # Only "auto" and "none" are sent: forced choices ("any", "tool") are a
    # 400 on Claude Opus 5.5, Sonnet 5.5 and Fable 5.1+. With no tools
    # declared there is nothing to choose from, so nothing is sent.
    if not request.tools or request.tool_choice is None:
        return {}
    return {"tool_choice": {"type": request.tool_choice}}


class AnthropicProvider(AIProvider):

    def __init__(self):
        self._client_instance = None

    @property
    def _client(self):
        # Built on first use, not at import: the provider is created when
        # the app starts, and building the client loads the whole SDK
        # (about 2 s of every cold start), which only chat requests need.
        if self._client_instance is None:
            self._client_instance = _anthropic().AsyncAnthropic(
                api_key=settings.ANTHROPIC_API_KEY,
            )
        return self._client_instance

    def _system_payload(self, request: ChatRequest):
        """System prompt as blocks, with the stable half cached.

        Render order is tools -> system -> messages, so a breakpoint on the
        stable system block caches the tool schemas with it — the largest
        single reusable span in the request.
        """

        if not request.system and not request.system_context:
            return _anthropic().NOT_GIVEN

        blocks = []

        if request.system:
            blocks.append(
                {
                    "type": "text",
                    "text": request.system,
                    "cache_control": _CACHE_CONTROL,
                }
            )

        # Deliberately unmarked, and last: this is the per-request half
        # (retrieved excerpts, live connection state). Marking it would
        # write a new cache entry on every request and never read one.
        if request.system_context:
            blocks.append({"type": "text", "text": request.system_context})

        return blocks

    def _apply_message_breakpoints(self, payload: list[dict]) -> None:
        """Mark up to three trailing positions in the conversation.

        Each agent round re-sends every prior tool result at full price
        without this. Markers accrue: the newest one writes, the older
        ones are read on the next round.
        """

        # (message index, block index) for every content block, in order.
        positions: list[tuple[int, int]] = [
            (message_index, block_index)
            for message_index, message in enumerate(payload)
            for block_index in range(
                len(message["content"])
                if isinstance(message["content"], list)
                else 1
            )
        ]

        if not positions:
            return

        chosen: list[tuple[int, int]] = []
        since_last = 0

        # Walk backwards from the newest block so the most recent turn is
        # always a breakpoint, then step back in lookback-sized strides.
        for offset, position in enumerate(reversed(positions)):
            if offset == 0 or since_last >= _LOOKBACK_BLOCKS:
                chosen.append(position)
                since_last = 0

                if len(chosen) == _MAX_MESSAGE_BREAKPOINTS:
                    break

            since_last += 1

        for message_index, block_index in chosen:
            message = payload[message_index]

            # A plain string carries no place to hang cache_control, so
            # promote it to a single text block first.
            if not isinstance(message["content"], list):
                message["content"] = [
                    {"type": "text", "text": message["content"]}
                ]

            message["content"][block_index]["cache_control"] = _CACHE_CONTROL

    def _messages_payload(self, request: ChatRequest) -> list[dict]:
        payload = []

        for message in request.messages:
            if message.tool_calls:
                blocks = []

                if message.content:
                    blocks.append({"type": "text", "text": message.content})

                blocks.extend(
                    {
                        "type": "tool_use",
                        "id": tool_call.id,
                        "name": tool_call.name,
                        "input": tool_call.input,
                    }
                    for tool_call in message.tool_calls
                )

                payload.append({"role": message.role, "content": blocks})
            elif message.tool_results:
                blocks = [
                    {
                        "type": "tool_result",
                        "tool_use_id": tool_result.tool_call_id,
                        "content": tool_result.content,
                        "is_error": tool_result.is_error,
                    }
                    for tool_result in message.tool_results
                ]

                payload.append({"role": message.role, "content": blocks})
            elif message.attachments:
                blocks = [
                    {
                        "type": "document" if a.media_type == "application/pdf" else "image",
                        "source": {
                            "type": "base64",
                            "media_type": a.media_type,
                            "data": a.data,
                        },
                    }
                    for a in message.attachments
                ]

                if message.content:
                    blocks.append({"type": "text", "text": message.content})

                payload.append({"role": message.role, "content": blocks})
            else:
                payload.append(
                    {"role": message.role, "content": message.content}
                )

        self._apply_message_breakpoints(payload)

        return payload

    def _tools_payload(
        self,
        tools: list[ToolDefinition] | None,
    ):
        if not tools:
            return _anthropic().NOT_GIVEN

        return [
            {
                "name": tool.name,
                "description": tool.description,
                "input_schema": tool.input_schema,
            }
            for tool in tools
        ]

    async def chat(
        self,
        request: ChatRequest,
    ) -> ChatResponse:

        try:
            response = await self._client.messages.create(
                model=request.model,
                max_tokens=request.max_tokens,
                system=self._system_payload(request),
                messages=self._messages_payload(request),
                tools=self._tools_payload(request.tools),
                **_tool_choice_kwargs(request),
                **_reasoning_kwargs(request.model),
                **_fallback_kwargs(request.model),
            )
        except _anthropic().RateLimitError as exc:
            raise AIProviderRateLimitError(str(exc)) from exc
        except _anthropic().AuthenticationError as exc:
            raise AIProviderAuthenticationError(str(exc)) from exc
        except (_anthropic().APIStatusError, _anthropic().APIConnectionError) as exc:
            raise AIProviderError(str(exc)) from exc

        text = "".join(
            block.text for block in response.content if block.type == "text"
        )

        tool_calls = [
            ToolCall(id=block.id, name=block.name, input=block.input)
            for block in response.content
            if block.type == "tool_use"
        ] or None

        return ChatResponse(
            content=text,
            model=response.model,
            stop_reason=response.stop_reason,
            usage=_usage_from(response.usage),
            tool_calls=tool_calls,
        )

    async def stream_chat(
        self,
        request: ChatRequest,
    ) -> AsyncIterator[StreamEvent]:

        try:
            async with self._client.messages.stream(
                model=request.model,
                max_tokens=request.max_tokens,
                system=self._system_payload(request),
                messages=self._messages_payload(request),
                tools=self._tools_payload(request.tools),
                **_tool_choice_kwargs(request),
                **_reasoning_kwargs(request.model),
                **_fallback_kwargs(request.model),
            ) as stream:
                async for text in stream.text_stream:
                    yield StreamEvent(type="text_delta", text=text)

                final_message = await stream.get_final_message()

                tool_calls = [
                    ToolCall(id=block.id, name=block.name, input=block.input)
                    for block in final_message.content
                    if block.type == "tool_use"
                ] or None

                yield StreamEvent(
                    type="message_stop",
                    usage=_usage_from(final_message.usage),
                    tool_calls=tool_calls,
                    stop_reason=final_message.stop_reason,
                )
        except _anthropic().RateLimitError as exc:
            raise AIProviderRateLimitError(str(exc)) from exc
        except _anthropic().AuthenticationError as exc:
            raise AIProviderAuthenticationError(str(exc)) from exc
        except (_anthropic().APIStatusError, _anthropic().APIConnectionError) as exc:
            raise AIProviderError(str(exc)) from exc

    async def count_tokens(
        self,
        request: ChatRequest,
    ) -> int:

        try:
            result = await self._client.messages.count_tokens(
                model=request.model,
                system=self._system_payload(request),
                messages=self._messages_payload(request),
                # Tools render *before* system in the prompt, so leaving
                # them out undercounted every estimate by the size of the
                # whole tool schema block — with 20+ registered tools that
                # is thousands of tokens, and it is exactly the figure the
                # budget pre-check relies on.
                tools=self._tools_payload(request.tools),
                **_tool_choice_kwargs(request),
            )
        except (_anthropic().APIStatusError, _anthropic().APIConnectionError) as exc:
            raise AIProviderError(str(exc)) from exc

        return result.input_tokens


anthropic_provider = AnthropicProvider()
