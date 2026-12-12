"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  Check,
  Copy,
  FileText,
  Headphones,
  History,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Mic,
  MicOff,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  UsersRound,
  User,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { GREETING, HandsFreeTurns, type TurnState } from "@/lib/hands-free";
import { Markdown } from "@/components/markdown";
import { toast } from "sonner";

import { ChangeActionCard } from "@/components/change-action-card";
import { EnvironmentBadge } from "@/components/environment-badge";
import { ModelObjectsPanel } from "@/components/model-objects-panel";
import { TeachAssistant } from "@/components/teach-assistant";
import { ChatChartCard } from "@/components/chat-chart";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { ApiError, apiRequest, streamRequest } from "@/lib/api-client";
import { fetchUsableConnections, USABLE_CONNECTIONS_KEY } from "@/lib/connections";
import { useRememberedChoice, useRememberedFlag } from "@/lib/use-remembered-flag";
import { cn } from "@/lib/utils";
import { directUpload } from "@/lib/uploads";
import { newCharts, placeCharts, type ChatChart } from "@/lib/chat-charts";
import { useVoice, withApprovalNotice } from "@/lib/voice";
import type {
  AgentInfo,
  ModelRoute,
  TM1Connection,
  ChatAttachmentInput,
  ConversationSummary,
  MessageResponse,
  StreamEvent,
  TaskRef,
  ToolAccess,
  ToolExecutionResponse,
} from "@/lib/types";

const NO_AGENT = "none";

const TASK_STATUS_LABEL: Record<string, string> = {
  active: "working",
  waiting_for_user: "waiting for you",
  waiting_for_approval: "waiting for approval",
  blocked: "blocked",
  completed: "completed",
  failed: "failed",
};

/** What hands-free is doing, in words. */
const TURN_LABEL: Record<TurnState, string> = {
  idle: "Hands-free on",
  listening: "Listening",
  processing: "Thinking…",
  speaking: "Speaking…",
  restarting: "One moment…",
  paused: "Paused",
  error: "Reconnecting to the microphone…",
};


// A request to see data drawn. General chat has no TM1 access, so such a
// request goes to the Analyst, which can query the model and chart it.
const CHART_REQUEST =
  /\b(chart|graph|plot|visuali[sz]e|visuali[sz]ation|dashboard|trend line)\b/i;
const CHART_AGENT = "analyst";

/**
 * The engineering jobs this assistant is for.
 *
 * Each one selects the agent that owns the work and prefills the opening
 * of the request — deliberately unfinished, because every one of these
 * needs a cube, process or rule name that only the user knows. Nothing is
 * sent until they complete it and press Enter.
 */
const TASKS: { label: string; agent: string; prompt: string; help: string }[] = [
  {
    label: "Generate TI",
    agent: "ti",
    prompt: "Generate a TurboIntegrator process that ",
    help: "The TI agent drafts a process following your Knowledge Base, compile-checks it against the server, and files it as a draft. Nothing is created in TM1 until a person deploys it.",
  },
  {
    label: "Explain TI",
    agent: "ti",
    prompt: "Explain the TurboIntegrator process ",
    help: "Reads the real process from your server and explains what each tab does, row by row, including what it writes to.",
  },
  {
    label: "Generate MDX",
    agent: "analyst",
    prompt: "Write an MDX query that returns ",
    help: "The analyst agent writes the query against your cube's actual dimensions and can run it read-only to check the result.",
  },
  {
    label: "Analyze rules",
    agent: "developer",
    prompt: "Review the rules on cube ",
    help: "Reads the cube's rules and explains what they calculate, in what order, and where a result could be wrong. Read-only unless you ask for a fix, which becomes a reviewable draft.",
  },
  {
    label: "Analyze feeders",
    agent: "developer",
    prompt:
      "Check the feeders on cube  for calculated cells that are never fed: ",
    help: "Finds rule-calculated cells with no feeder — the usual cause of a total that shows zero — and proposes the feeder as a draft.",
  },
  {
    label: "Document cube",
    agent: "documentation",
    prompt: "Write technical documentation for cube ",
    help: "The documentation agent reads the cube, its dimensions, rules and dependent processes from the live model and writes them up.",
  },
];

/**
 * Which model answers (backend src/ai/routing.py): AUTO, or a tier chosen
 * outright. AUTO is the default — it picks per message by fixed rules and
 * every answer says which model it used and why. The choice is remembered.
 */
const MODELS = [
  {
    id: "auto",
    label: "Auto",
    help: "Picks the model for each message by fixed rules: plain questions and documentation → Fast; TI work and troubleshooting → Balanced; architecture, review, or a PROD server → Best. Each answer says which model it used and why.",
  },
  {
    id: "fast",
    label: "Fast",
    help: "Claude Sonnet 5.5. Quickest and cheapest — for plain questions and explanations.",
  },
  {
    id: "balanced",
    label: "Balanced",
    help: "Claude Opus 5.5. Strong and about half the price of Best per token — the right choice for most TI development and troubleshooting.",
  },
  {
    id: "best",
    label: "Best",
    help: "Claude Fable 5.2, the most capable Claude model. Slower and dearer, with the most careful reasoning — for tangled rule and feeder logic or a large TI refactor.",
  },
] as const;

// Choices saved before routing existed, by model name.
const LEGACY_MODEL_CHOICES: Record<string, string> = {
  "claude-sonnet-5": "balanced",
  "claude-opus-5": "best",
  "claude-opus-5-5": "balanced",
  "claude-fable-5-2": "best",
};

const TIER_LABEL: Record<string, string> = { fast: "Fast", balanced: "Balanced", best: "Best" };

function routeLine(route: ModelRoute): string {
  const model = route.model.replace("claude-", "").replace(/-/g, " ");
  const tier = route.tier ? `${TIER_LABEL[route.tier]} · ` : "";
  return `${tier}${model} — ${route.reason}${route.fell_back ? " (the first model was busy; answered by the fallback)" : ""}`;
}

const MODEL_STORAGE_KEY = "pa-copilot-model";

function readStoredModel(): string {
  if (typeof window === "undefined") return MODELS[0].id;

  try {
    const raw = window.localStorage.getItem(MODEL_STORAGE_KEY);
    const stored = raw && LEGACY_MODEL_CHOICES[raw] ? LEGACY_MODEL_CHOICES[raw] : raw;

    return MODELS.some((model) => model.id === stored) ? stored! : MODELS[0].id;
  } catch {
    return MODELS[0].id;
  }
}

// .pro / .txt / .ti: a local TI process, compared with or validated
// against the server by the agent (diff_process, validate_process_code).
const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".docx",
  ".pro",
  ".txt",
  ".ti",
];
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
// Above this the file goes to storage first and the message carries its
// key: the API cannot accept a body over 4.5 MB, and base64 adds a third.
const INLINE_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;

interface ToolCallEvent {
  name: string;
  status: "success" | "error";
  // From the backend's tool classification — never from the model.
  access?: ToolAccess | null;
  category?: string | null;
  target?: string | null;
  evidence?: string | null;
  requiresApproval?: boolean | null;
  durationMs?: number | null;
}

const ACCESS_LABEL: Record<ToolAccess, string> = {
  READ: "Read only",
  VALIDATE: "Validate — nothing saved",
  WRITE: "Draft change — waits for approval",
  EXECUTE: "Draft run — waits for approval",
  ADMIN: "Administration",
};

const CATEGORY_LABEL: Record<string, string> = {
  discovery: "Model discovery",
  exploration: "Model exploration",
  dependencies: "Dependency graph",
  cells: "Cell analysis",
  diagnostics: "Diagnostics",
  development: "TI development",
  change_management: "Change management",
  execution: "Process execution",
  governance: "Model quality",
  knowledge: "Knowledge base",
};

/** One tool call in the timeline. Hover or focus shows what it did, on
 * what, with which access, where its answer came from and how long it
 * took — so a reader can tell a live TM1 read from a draft proposal
 * without opening the audit log. */
function ToolChip({ call }: { call: ToolCallEvent }) {
  const drafted = call.requiresApproval && call.status === "success";
  const detail = (
    <div className="space-y-0.5 text-left">
      <p className="font-medium">{call.name}</p>
      {call.category ? <p>Purpose: {CATEGORY_LABEL[call.category] ?? call.category}</p> : null}
      {call.target ? <p>Target: {call.target}</p> : null}
      {call.access ? <p>Access: {ACCESS_LABEL[call.access] ?? call.access}</p> : null}
      {call.evidence ? <p>Evidence: {call.evidence}</p> : null}
      <p>
        Status: {call.status === "error" ? "could not run" : "succeeded"}
        {typeof call.durationMs === "number" ? ` · ${call.durationMs} ms` : ""}
      </p>
    </div>
  );

  return (
    <Tip content={detail} side="bottom">
      <button
        type="button"
        className={cn(
          "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs",
          call.status === "error"
            ? "border-destructive/40 bg-destructive/10 text-destructive"
            : drafted
              ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
              : "border-transparent bg-secondary text-secondary-foreground",
        )}
      >
        <Wrench className="h-3 w-3" />
        {call.name}
        {call.target ? (
          <span className="max-w-[10rem] truncate text-muted-foreground">
            · {call.target}
          </span>
        ) : null}
        {drafted ? <span className="font-medium">· awaiting approval</span> : null}
      </button>
    </Tip>
  );
}

/** The verified sources an answer drew on: distinct evidence labels of the
 * calls that succeeded. What the model concluded from them is labelled in
 * the answer itself ("Inferred:"), per the backend's evidence rules. */
function EvidenceStrip({ calls }: { calls: ToolCallEvent[] }) {
  const sources = Array.from(
    new Set(
      calls
        .filter((c) => c.status === "success" && c.evidence && c.access !== "WRITE" && c.access !== "EXECUTE")
        .map((c) => c.evidence as string),
    ),
  );

  if (!sources.length) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="font-medium">Evidence</span>
      {sources.map((source) => (
        <span key={source} className="inline-flex items-center gap-1">
          <ShieldCheck className="h-3 w-3 text-primary" />
          {source}
        </span>
      ))}
    </div>
  );
}

interface ThreadMessage {
  id?: string;
  role: "user" | "assistant";
  content: string;
  model?: string;
  totalTokens?: number;
  estimatedCostUsd?: number;
  // Which model answered and why (AUTO / a chosen tier; fell back?).
  route?: ModelRoute;
  toolCalls?: ToolCallEvent[];
  isError?: boolean;
  // The stream ended without "done" or "error": the connection dropped.
  // A server writing into a connection that died silently can still finish
  // and save the answer, so the thread offers a reload rather than a retry.
  interrupted?: boolean;
  // The person pressed Stop: what arrived is kept, and nothing is lost.
  stopped?: boolean;
  attachmentNames?: string[];
  // Charts the analyst showed during this turn (show_chart).
  charts?: ChatChart[];
  // When the server saved it; places charts in a reopened conversation.
  createdAt?: string;
}

const number = new Intl.NumberFormat("en-US").format;

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong.";
}

const AGENT_ACRONYMS: Record<string, string> = { ti: "TI" };

function titleCase(value: string): string {
  return (
    AGENT_ACRONYMS[value] ?? value.charAt(0).toUpperCase() + value.slice(1)
  );
}

// Clicking a tool badge fills the input with a starter prompt instead of
// the user having to type or copy-paste one — placeholders in [brackets]
// stand in for the specific object name only the user knows, since most
// of these tools take a required argument we can't guess. Never
// auto-sends: the user still reviews/edits before hitting Send.
const TOOL_PROMPTS: Record<string, string> = {
  list_cubes: "List all cubes in the model.",
  get_cube: "Show me details about the [cube name] cube.",
  get_cube_rules: "Show me the rules for the [cube name] cube.",
  list_dimensions: "List all dimensions in the model.",
  get_dimension: "Show me details about the [dimension name] dimension.",
  list_dimension_elements: "List the elements in the [dimension name] dimension.",
  list_processes: "List all processes.",
  get_process: "Show me the [process name] process.",
  list_chores: "List all chores.",
  get_chore: "Show me the [chore name] chore.",
  get_object_relationships: "What are the relationships for [object name]?",
  find_dependents: "What depends on [object name]?",
  find_dependencies: "What does [object name] depend on?",
  dependency_path: "Is there a dependency path between [object A] and [object B]?",
  find_unused_objects: "Find unused objects in the model.",
  execute_mdx: "Run this MDX query: [paste MDX here]",
  propose_rule_update: "Draft an update to the rules for the [cube name] cube: ",
  propose_process_update: "Draft a new TI process named [process name] that ",
  propose_process_copy:
    "Create a copy of the [process name] process named [new process name].",
  propose_cell_write: "In the [cube name] cube, set [element, element, ...] to [value] because ",
  propose_view: "Draft a public view named [view name] on the [cube name] cube showing ",
};

function toolPrompt(tool: string): string {
  return TOOL_PROMPTS[tool] ?? `Use ${tool} to `;
}

// AI responses are Markdown. The renderer lives in @/components/markdown
// so that Chat and the Knowledge Base show the same model output the
// same way — the map used to be defined here, and the Knowledge page,
// lacking it, printed **bold** literally.

function bucketLabel(isoDate: string): string {
  const date = new Date(isoDate);
  const now = new Date();
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round(
    (startOfDay(now) - startOfDay(date)) / (1000 * 60 * 60 * 24),
  );

  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays <= 7) return "Last 7 days";
  return "Older";
}

const BUCKET_ORDER = ["Today", "Yesterday", "Last 7 days", "Older"];

// Heuristic: TM1 tool arguments carry the referenced object's name under one
// of these keys — surfaced in the Context panel so the AI's reasoning ties
// back to concrete model objects, not just tool names.
const NAME_ARG_KEYS = [
  "cube_name",
  "dimension_name",
  "process_name",
  "chore_name",
  "object_name",
  "name",
  "from_name",
  "to_name",
];

// propose_rule_update / propose_process_update return a small JSON result
// (draft_change_id, status, validation_errors, impact, a fixed disclaimer
// note) — well under the 500-char audit-log truncation limit, so this is
// safe to parse directly rather than needing a dedicated field.
// apply_change (TM1_MODE=readwrite, DEV only) returns the same change as
// change_id once executed; the card then offers to roll it back.
const DRAFT_TOOL_NAMES = new Set([
  "propose_rule_update",
  "propose_cell_write",
  "propose_view",
  "propose_process_update",
  "propose_process_copy",
  "propose_process_run",
  "apply_change",
]);

function draftChangeId(execution: ToolExecutionResponse): string | null {
  if (!DRAFT_TOOL_NAMES.has(execution.tool_name) || execution.status !== "success") {
    return null;
  }
  if (typeof execution.arguments.connection_id !== "string") return null;

  try {
    const parsed = JSON.parse(execution.result_summary ?? "");
    const id = execution.tool_name === "apply_change" ? parsed.change_id : parsed.draft_change_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

function referencedObjects(
  executions: ToolExecutionResponse[] | undefined,
): { label: string; toolName: string }[] {
  if (!executions?.length) return [];

  const seen = new Set<string>();
  const objects: { label: string; toolName: string }[] = [];

  for (const execution of executions) {
    for (const key of NAME_ARG_KEYS) {
      const value = execution.arguments[key];

      if (typeof value === "string" && value.length > 0 && !seen.has(value)) {
        seen.add(value);
        objects.push({ label: value, toolName: execution.tool_name });
      }
    }
  }

  return objects;
}

export default function ChatPage() {
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const [agent, setAgent] = useState<string>(() => searchParams.get("agent") ?? NO_AGENT);
  const [model, setModel] = useState<string>(readStoredModel);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Either side pane can be put away so the conversation gets the room;
  // remembered per browser.
  const [showHistory, setShowHistory] = useRememberedFlag("pa-copilot-chat-history", true);
  const [showContext, setShowContext] = useRememberedFlag("pa-copilot-chat-context", true);
  // Maximized, the chat covers the app menu and header and drops both
  // side panes: the whole window is the conversation. Esc restores it.
  const [expanded, setExpanded] = useRememberedFlag("pa-copilot-chat-expanded", false);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      // An open dialog or menu takes Esc for itself first.
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("[role=dialog],[role=listbox],[role=menu]")) {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, setExpanded]);

  const chooseModel = (id: string) => {
    setModel(id);

    try {
      window.localStorage.setItem(MODEL_STORAGE_KEY, id);
    } catch {
      // Private mode or blocked storage: the choice still holds for this
      // session, which is what the state above is for.
    }
  };
  const [input, setInput] = useState(() => searchParams.get("prompt") ?? "");
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  // What the assistant is doing right now. Without it, a pause while the
  // model thinks or a TM1 call runs looks identical to a stalled page.
  const [streamActivity, setStreamActivity] = useState("Thinking…");
  const [search, setSearch] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ConversationSummary | null>(
    null,
  );
  // True when the pending request came from the microphone. Answers to
  // typed questions are not spoken: audio nobody asked for is worse
  // than no audio.
  const [lastInputWasVoice, setLastInputWasVoice] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachmentInput[]>(
    [],
  );
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  // The answer being read aloud from its speaker button.
  const [readingIndex, setReadingIndex] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Voice is not a separate assistant: the transcript lands in this
  // same composer and is sent through the same `send` path as typed
  // text, so RBAC, tool permissions, approval gates, audit logging and
  // usage accounting are inherited rather than reimplemented. See
  // src/lib/voice.ts.
  // Hands-free conversation: speak, it sends when you stop, the answer
  // is read aloud, and it listens again. Refs as well as state, because
  // the voice callbacks run between renders.
  const [handsFree, setHandsFree] = useState(false);
  const handsFreeRef = useRef(false);
  const isStreamingRef = useRef(false);
  const sendRef = useRef<(text?: string) => Promise<void>>(async () => {});
  // What the composer held when dictation started.
  const dictationBaseRef = useRef("");
  // Whose turn it is in hands-free (src/lib/hands-free.ts): the single
  // source of truth for listening, thinking, speaking and pausing.
  const [turnState, setTurnState] = useState<TurnState>("idle");
  const [turnMessage, setTurnMessage] = useState<string | null>(null);
  const turnsRef = useRef<HandsFreeTurns | null>(null);
  // The task this conversation is working on (task memory), as the last
  // answer reported it; `newTaskNext` starts a fresh one on the next send.
  const [task, setTask] = useState<{ id: string; title: string; status: string } | null>(null);
  const [newTaskNext, setNewTaskNext] = useState(false);

  const voice = useVoice({
    onTranscript: (guess) => {
      setLastInputWasVoice(true);
      // Hands-free sends the whole sentence when the microphone stops
      // (onFinal) instead of filling the box.
      if (handsFreeRef.current) {
        turnsRef.current?.onHeard();
        return;
      }
      // The guess replaces what this dictation wrote so far; anything
      // typed before it stays.
      const base = dictationBaseRef.current;
      setInput(base ? `${base} ${guess}` : guess);
      inputRef.current?.focus();
    },
    onFinal: (text, speechEndedAt) => turnsRef.current?.onFinal(text, speechEndedAt),
    // Also fires in the pauses between streamed sentences; the controller
    // hands the turn back only once the answer has finished arriving.
    onSpeechDone: () => turnsRef.current?.onSpeechDone(),
    onNoSpeech: () => turnsRef.current?.onNoSpeech(),
    onError: (code) => turnsRef.current?.onError(code),
    // Chrome may end the microphone with no words and no error; for
    // hands-free that is silence, not a reason to wait forever.
    onSilentEnd: () => turnsRef.current?.onNoSpeech(),
  });

  // The controller talks to the browser through these; read through a ref
  // because it outlives renders.
  const voiceRef = useRef(voice);
  useEffect(() => {
    voiceRef.current = voice;
  });

  useEffect(() => {
    const turns = new HandsFreeTurns({
      startListening: () => voiceRef.current.start(),
      stopListening: () => voiceRef.current.stop(),
      stopSpeaking: () => voiceRef.current.stopSpeaking(),
      speak: (text) => voiceRef.current.speak(text),
      submit: (text) => void sendRef.current(text),
      onChange: (state, note) => {
        // One line per spoken turn, measured from the moment the speaker
        // stopped: transcript, submission, first words, answer done,
        // speech start and end, microphone open again.
        if (state === "listening" && turns.timings.listening_again !== undefined) {
          console.info("[voice] turn timings (ms since speech ended)", { ...turns.timings });
          turns.timings = {};
        }
        setTurnState(state);
        setTurnMessage(note);
        const on = turns.isOn;
        handsFreeRef.current = on;
        setHandsFree(on);
      },
    });
    turnsRef.current = turns;
    // A tab in the background keeps no open microphone.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") turns.onHidden();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      turns.dispose();
    };
  }, []);

  // Speech of an answer started: the microphone must already be closed.
  // Speech ending by any route — finished, failed, or cancelled from a
  // button — hands the turn back, so the conversation cannot sit in
  // "speaking" with nothing playing.
  useEffect(() => {
    if (voice.state === "speaking") turnsRef.current?.onSpeaking();
    else turnsRef.current?.onSpeechDone();
  }, [voice.state]);


  // A name picked in the side panel's object list goes into the prompt
  // where the user is typing, so they need not switch pages to look it up.
  const insertObjectName = (name: string) => {
    setInput((previous) => (previous.trim() ? `${previous.replace(/\s+$/, "")} ${name}` : name));
    inputRef.current?.focus();
  };

  const insertToolPrompt = (tool: string) => {
    setInput(toolPrompt(tool));
    inputRef.current?.focus();
  };

  // No backend support for editing/deleting a sent message or truncating a
  // conversation, so this doesn't try to rewrite history — it just loads the
  // original text back into the composer for the user to revise and send as
  // a normal new message, same as any other edit-and-resubmit affordance.
  const editMessage = (content: string) => {
    setInput(content);
    inputRef.current?.focus();
  };

  const copyMessage = async (content: string, index: number) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIndex(index);
      setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 1500);
    } catch {
      toast.error("Couldn't copy — clipboard access was denied.");
    }
  };

  const isListening =
    voice.state === "listening" || voice.state === "requesting-permission";

  // Any answer can be read aloud on request, typed question or not; the
  // automatic read-out stays for dictated questions only.
  // Only while speech is actually playing: when it ends, no button
  // stays in its "stop" state.
  const readingNow = voice.state === "speaking" ? readingIndex : null;

  const toggleReadAloud = (content: string, index: number) => {
    if (readingNow === index) {
      voice.stopSpeaking();
      setReadingIndex(null);
      return;
    }

    voice.speak(content, { explicit: true });
    setReadingIndex(index);
  };

  // After a turn: charts the analyst showed go on the answer just given.
  const attachNewCharts = async (id: string) => {
    try {
      const executions = await queryClient.fetchQuery({
        queryKey: ["ai-tool-executions", id],
        queryFn: () =>
          apiRequest<ToolExecutionResponse[]>(
            `/ai/conversations/${id}/tool-executions`,
          ),
      });

      setMessages((previous) => {
        const shown = new Set(
          previous.flatMap((m) => (m.charts ?? []).map((c) => c.executionId)),
        );
        const charts = newCharts(executions, shown);
        const lastIndex = previous.length - 1;

        if (!charts.length || previous[lastIndex]?.role !== "assistant") {
          return previous;
        }

        const next = [...previous];
        next[lastIndex] = {
          ...next[lastIndex],
          charts: [...(next[lastIndex].charts ?? []), ...charts],
        };
        return next;
      });
    } catch {
      // The chart is extra: the answer stands, and the tool timeline
      // still lists the call.
    }
  };

  const toggleListening = () => {
    if (isListening) {
      voice.stop();
      return;
    }

    dictationBaseRef.current = input.trim();
    voice.start();
  };

  const toggleHandsFree = () => {
    const turns = turnsRef.current;
    if (!turns) return;
    if (turns.state === "paused") return turns.resume();
    if (turns.isOn) return turns.disable();
    handsFreeRef.current = true;
    turns.enable(GREETING);
  };

  /** What the status line says. "Listening" only while the browser has
   *  the microphone open; a controller waiting on it says so. */
  const voiceLabel = (): string => {
    if (turnMessage) return turnMessage;
    if (turnState === "listening") {
      if (voice.state === "requesting-permission") return "Waiting for microphone permission…";
      if (voice.state !== "listening") return "Reconnecting to the microphone…";
    }
    return TURN_LABEL[turnState];
  };

  const readFileAsBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        // result is "data:<mime>;base64,<data>" — strip the prefix, the
        // backend only wants the raw base64 payload.
        const result = reader.result as string;
        resolve(result.slice(result.indexOf(",") + 1));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files?.length) return;

    if (pendingAttachments.length + files.length > MAX_ATTACHMENTS) {
      toast.error(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }

    const accepted: ChatAttachmentInput[] = [];

    for (const file of Array.from(files)) {
      const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();

      if (!ACCEPTED_ATTACHMENT_EXTENSIONS.includes(extension)) {
        toast.error(`"${file.name}" isn't a supported file type (PDF, JPG, PNG, DOCX).`);
        continue;
      }

      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(`"${file.name}" is too large — attachments are capped at 15MB.`);
        continue;
      }

      try {
        if (file.size > INLINE_ATTACHMENT_BYTES) {
          const ref = await directUpload(file);

          if (!ref) {
            toast.error(
              `"${file.name}" is over 3MB and this server has no direct upload configured.`,
            );
            continue;
          }

          accepted.push({
            filename: file.name,
            content_type: file.type,
            upload_key: ref.key,
          });
          continue;
        }

        const data = await readFileAsBase64(file);
        accepted.push({ filename: file.name, content_type: file.type, data });
      } catch (error) {
        toast.error(
          error instanceof ApiError ? error.message : `Couldn't read "${file.name}".`,
        );
      }
    }

    setPendingAttachments((previous) => [...previous, ...accepted]);
  };

  const removeAttachment = (filename: string) => {
    setPendingAttachments((previous) => previous.filter((a) => a.filename !== filename));
  };

  const agentsQuery = useQuery({
    queryKey: ["ai-agents"],
    queryFn: () => apiRequest<AgentInfo[]>("/ai/agents"),
  });

  // Which TM1 server the agent works on. Chosen here, not guessed by the
  // model: with two connections it could read one and answer as if it
  // were the other. The last choice is remembered; until one is made,
  // the first active connection.
  const connectionsQuery = useQuery({
    queryKey: USABLE_CONNECTIONS_KEY,
    queryFn: fetchUsableConnections,
  });
  const servers = (connectionsQuery.data ?? []).filter((c) => c.is_active);
  const [rememberedServer, setServer] = useRememberedChoice("pa-copilot-chat-connection");
  const server =
    servers.find((c) => c.id === rememberedServer) ?? servers[0] ?? null;

  const conversationsQuery = useQuery({
    queryKey: ["ai-conversations"],
    queryFn: () => apiRequest<ConversationSummary[]>("/ai/conversations"),
  });

  const toolExecutionsQuery = useQuery({
    queryKey: ["ai-tool-executions", conversationId],
    queryFn: () =>
      apiRequest<ToolExecutionResponse[]>(
        `/ai/conversations/${conversationId}/tool-executions`,
      ),
    enabled: conversationId !== null,
  });

  const shareMutation = useMutation({
    mutationFn: ({ id, share }: { id: string; share: boolean }) =>
      apiRequest<ConversationSummary>(`/ai/conversations/${id}/visibility`, {
        method: "PUT",
        body: { visibility: share ? "organization" : "private" },
      }),
    onSuccess: (conversation) => {
      toast.success(
        conversation.visibility === "organization"
          ? "Shared: everyone in your organization can read it on the Team page, including any TM1 data in it. Only you can continue it."
          : "Private again: only you can see it.",
      );
      queryClient.invalidateQueries({ queryKey: ["ai-conversations"] });
      queryClient.invalidateQueries({ queryKey: ["team"] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      apiRequest<ConversationSummary>(`/ai/conversations/${id}`, {
        method: "PATCH",
        body: { title },
      }),
    onSuccess: () => {
      setRenamingId(null);
      queryClient.invalidateQueries({ queryKey: ["ai-conversations"] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest<null>(`/ai/conversations/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      toast.success("Conversation deleted.");
      setDeleteTarget(null);
      if (conversationId === id) {
        newConversation();
      }
      queryClient.invalidateQueries({ queryKey: ["ai-conversations"] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const scrollToBottom = () =>
    queueMicrotask(() =>
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }),
    );

  const newConversation = () => {
    setConversationId(null);
    setMessages([]);
    setTask(null);
    setNewTaskNext(false);
  };

  /** Select the agent that owns a task and open its request. */
  const startTask = (task: { agent: string; prompt: string }) => {
    setAgent(task.agent);
    setInput(task.prompt);
    inputRef.current?.focus();
  };

  const openConversation = async (id: string) => {
    if (isStreaming) return;

    setConversationId(id);
    setNewTaskNext(false);
    // The task this conversation was working on, so the next message —
    // typed or spoken — continues it.
    apiRequest<TaskRef[]>(`/ai/tasks?conversation_id=${id}&limit=5`)
      .then((tasks) => {
        const open = tasks.find((t) => !["archived", "cancelled"].includes(t.status));
        setTask(open ? { id: open.id, title: open.title, status: open.status } : null);
      })
      .catch(() => setTask(null));

    try {
      const [history, executions] = await Promise.all([
        apiRequest<MessageResponse[]>(`/ai/conversations/${id}/messages`),
        // Only for redrawing charts; the conversation opens without them.
        apiRequest<ToolExecutionResponse[]>(
          `/ai/conversations/${id}/tool-executions`,
        ).catch(() => [] as ToolExecutionResponse[]),
      ]);

      const thread: ThreadMessage[] = history.map((m) => ({
        id: m.id,
        role: m.role === "user" ? "user" : "assistant",
        content: m.content,
        createdAt: m.created_at,
      }));
      const placed = placeCharts(thread, executions);

      setMessages(
        thread.map((m, index) =>
          placed.has(index) ? { ...m, charts: placed.get(index) } : m,
        ),
      );
      scrollToBottom();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  // Opened from the dashboard's recent activity (?conversation=<id>).
  // Guarded by a ref rather than by state so that navigating away inside
  // the page — starting a new conversation, say — does not pull the user
  // back to the linked one on the next render.
  const openedFromUrl = useRef(false);
  const linkedConversation = searchParams.get("conversation");

  useEffect(() => {
    if (openedFromUrl.current || !linkedConversation) return;

    openedFromUrl.current = true;
    void openConversation(linkedConversation);
    // openConversation is recreated every render and would re-run this on
    // each one; the ref above is what makes it happen once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedConversation]);

  const markStopped = (id: string | null) => {
    if (id) {
      setConversationId(id);
      queryClient.invalidateQueries({ queryKey: ["ai-conversations"] });
    }

    setMessages((previous) => {
      const next = [...previous];
      const last = next[next.length - 1];
      if (last?.role === "assistant") next[next.length - 1] = { ...last, stopped: true };
      return next;
    });
  };

  const markInterrupted = (id: string | null) => {
    if (id) {
      setConversationId(id);
    }

    setMessages((previous) => {
      const next = [...previous];
      const last = next[next.length - 1];
      next[next.length - 1] = { ...last, interrupted: true };
      return next;
    });

    toast.error("The connection dropped before the answer finished.");
  };

  // The answer being streamed now, so Stop can end it.
  const streamAbortRef = useRef<AbortController | null>(null);

  const stop = () => {
    streamAbortRef.current?.abort();
    voice.stopSpeaking();
  };

  // Esc stops an answer in progress. Captured first, so it does not also
  // leave the maximized view.
  useEffect(() => {
    if (!isStreaming) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("[role=dialog],[role=listbox],[role=menu]")) {
        event.preventDefault();
        streamAbortRef.current?.abort();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isStreaming]);

  const send = async (spoken?: string) => {
    const message = (typeof spoken === "string" ? spoken : input).trim();
    // Read the answer aloud after a dictated question, and always in
    // hands-free — where the question arrives before the state that
    // says it was spoken has re-rendered.
    const speakReply = lastInputWasVoice || handsFreeRef.current;

    if ((!message && pendingAttachments.length === 0) || isStreaming) return;

    const attachmentsForThisMessage = pendingAttachments;

    const routeToAnalyst =
      agent === NO_AGENT &&
      CHART_REQUEST.test(message) &&
      (agentsQuery.data ?? []).some((a) => a.name === CHART_AGENT);
    const turnAgent = routeToAnalyst ? CHART_AGENT : agent;

    if (routeToAnalyst) {
      setAgent(CHART_AGENT);
      toast.info(
        "Switched to the Analyst agent: it reads your TM1 data and draws the chart.",
      );
    }

    setMessages((previous) => [
      ...previous,
      {
        role: "user",
        content: message,
        attachmentNames: attachmentsForThisMessage.map((a) => a.filename),
      },
      { role: "assistant", content: "", toolCalls: [] },
    ]);
    setInput("");
    setPendingAttachments([]);
    setIsStreaming(true);
    isStreamingRef.current = true;
    turnsRef.current?.onAnswerStarted();
    setStreamActivity("Thinking…");
    const startNewTask = newTaskNext;
    setNewTaskNext(false);
    scrollToBottom();

    // Whether the stream reached a real ending. If it did not, the
    // connection dropped — say so instead of leaving half an answer that
    // looks finished.
    let finished = false;
    let streamConversationId = conversationId;
    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      const stream = streamRequest<StreamEvent>("/ai/chat/stream", {
        message,
        conversation_id: conversationId ?? undefined,
        agent: turnAgent === NO_AGENT ? undefined : turnAgent,
        enable_tools: turnAgent !== NO_AGENT,
        connection_id: server?.id,
        model,
        new_task: startNewTask || undefined,
        attachments: attachmentsForThisMessage.length
          ? attachmentsForThisMessage
          : undefined,
      }, controller.signal);

      voice.resetStream();

      // Accumulated here rather than read back out of `messages`.
      // `setMessages` does not run its updater synchronously, so a
      // value computed inside one is still empty on the next line —
      // which silently disabled streaming speech until a test caught
      // the doubled full stop it produced.
      let assistantText = "";
      let lastEventWasTool = false;
      // A change drafted this turn is announced when the answer is spoken.
      let draftedChange = false;

      for await (const event of stream) {
        if (event.type === "start") {
          streamConversationId = event.conversation_id;
          if (event.task !== undefined) setTask(event.task ?? null);
        } else if (event.type === "text_delta") {
          // Each tool round's narration arrives as its own run of text.
          // Joined directly they read "definition.Let me trace", so a
          // paragraph break goes between them.
          const separator =
            lastEventWasTool && assistantText && !/\s$/.test(assistantText)
              ? "\n\n"
              : "";
          const text = separator + event.text;

          lastEventWasTool = false;
          if (!assistantText) turnsRef.current?.onFirstToken();
          assistantText += text;
          setStreamActivity("Writing…");

          setMessages((previous) => {
            const next = [...previous];
            const last = next[next.length - 1];
            next[next.length - 1] = { ...last, content: last.content + text };
            return next;
          });

          // Speech follows the stream instead of waiting for the whole
          // answer. With a tool-using model the first sentence is ready
          // seconds before the last one, and the user previously sat in
          // silence for all of it.
          if (speakReply) {
            voice.speakStreaming(assistantText);
          }

          scrollToBottom();
        } else if (event.type === "tool_call") {
          lastEventWasTool = true;
          if (event.tool_requires_approval && event.tool_status !== "error") draftedChange = true;
          setStreamActivity(
            event.tool_status === "error"
              ? `${event.tool_name} could not run — continuing…`
              : `Ran ${event.tool_name} — continuing…`,
          );

          setMessages((previous) => {
            const next = [...previous];
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              toolCalls: [
                ...(last.toolCalls ?? []),
                {
                  name: event.tool_name,
                  status: event.tool_status,
                  access: event.tool_access,
                  category: event.tool_category,
                  target: event.tool_target,
                  evidence: event.tool_evidence,
                  requiresApproval: event.tool_requires_approval,
                  durationMs: event.tool_duration_ms,
                },
              ],
            };
            return next;
          });
        } else if (event.type === "route") {
          setMessages((previous) => {
            const next = [...previous];
            const last = next[next.length - 1];
            if (last?.role === "assistant") next[next.length - 1] = { ...last, route: event.route };
            return next;
          });
        } else if (event.type === "done") {
          finished = true;
          if (event.task !== undefined) setTask(event.task ?? null);
          const isNewConversation = conversationId === null;
          setConversationId(event.conversation_id);

          setMessages((previous) => {
            const next = [...previous];
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              id: event.message_id,
              totalTokens: event.usage.input_tokens + event.usage.output_tokens,
              estimatedCostUsd: event.estimated_cost_usd,
              route: event.route ?? last.route,
            };
            return next;
          });

          queryClient.invalidateQueries({
            queryKey: ["ai-tool-executions", event.conversation_id],
          });
          void attachNewCharts(event.conversation_id);

          if (isNewConversation) {
            queryClient.invalidateQueries({ queryKey: ["ai-conversations"] });
          }

          // Most of the answer has already been spoken while it
          // streamed; this flushes a trailing fragment with no closing
          // punctuation so the last words are not dropped.
          if (speakReply) {
            voice.speakStreaming(withApprovalNotice(assistantText, draftedChange), { final: true });
            setLastInputWasVoice(false);
          }
        } else if (event.type === "error") {
          finished = true;
          setMessages((previous) => {
            const next = [...previous];
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              // The reason stays on the answer: a red bubble holding only the
              // narration so far gave no hint why it stopped once the toast
              // had gone.
              content: last.content
                ? `${last.content}\n\n**The answer stopped:** ${event.message}`
                : event.message,
              isError: true,
            };
            return next;
          });
          toast.error(event.message);
        }
      }

      if (!finished && controller.signal.aborted) {
        markStopped(streamConversationId);
      } else if (!finished) {
        markInterrupted(streamConversationId);
      }
    } catch (error) {
      if (controller.signal.aborted) {
        markStopped(streamConversationId);
      } else if (streamConversationId) {
        // Failed mid-answer rather than before it started: the answer may
        // still be completing on the server.
        markInterrupted(streamConversationId);
      } else {
        toast.error(errorMessage(error));
        setMessages((previous) => {
          const next = [...previous];
          const last = next[next.length - 1];
          next[next.length - 1] = { ...last, isError: true };
          return next;
        });
      }
    } finally {
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      setIsStreaming(false);
      isStreamingRef.current = false;
      scrollToBottom();
      // Hands the turn back: at once if nothing is being read aloud
      // (muted, or an error), otherwise when the speech finishes.
      turnsRef.current?.onAnswerDone(voice.isSpeaking(), !finished && !controller.signal.aborted);
    }
  };

  useEffect(() => {
    sendRef.current = send;
  });

  const selectedAgent = agentsQuery.data?.find((a) => a.name === agent);
  const referenced = referencedObjects(toolExecutionsQuery.data);

  const filteredConversations = (conversationsQuery.data ?? []).filter((c) =>
    (c.title ?? "Untitled conversation")
      .toLowerCase()
      .includes(search.toLowerCase()),
  );

  const buckets = BUCKET_ORDER.map((label) => ({
    label,
    conversations: filteredConversations.filter(
      (c) => bucketLabel(c.created_at) === label,
    ),
  })).filter((bucket) => bucket.conversations.length > 0);

  // One list, rendered in the desktop aside or in the phone drawer —
  // never both at once, so the tour handle inside it stays unique.
  const conversationList = (
    <>
        <Button size="sm" onClick={newConversation} disabled={isStreaming} data-tour="chat-new">
          <MessageSquarePlus className="mr-2 h-4 w-4" />
          New conversation
        </Button>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            data-tour="chat-history"
            placeholder="Search conversations"
            className="pl-7"
          />
        </div>
        <div className="flex-1 space-y-4 overflow-y-auto" data-tour="chat-conversations">
          {conversationsQuery.isError ? (
            <p className="text-sm text-destructive">
              Failed to load conversations: {errorMessage(conversationsQuery.error)}
            </p>
          ) : conversationsQuery.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : !filteredConversations.length ? (
            <p className="text-sm text-muted-foreground">
              No conversations yet.
            </p>
          ) : (
            buckets.map((bucket) => (
              <div key={bucket.label}>
                <p className="mb-1 px-1 text-xs font-medium text-muted-foreground">
                  {bucket.label}
                </p>
                <div className="space-y-0.5">
                  {bucket.conversations.map((conversation) => (
                    <div
                      key={conversation.id}
                      className={cn(
                        "group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm hover:bg-accent",
                        conversation.id === conversationId && "bg-accent",
                      )}
                    >
                      {renamingId === conversation.id ? (
                        <>
                          <Input
                            autoFocus
                            value={renameValue}
                            onChange={(event) => setRenameValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                renameMutation.mutate({
                                  id: conversation.id,
                                  title: renameValue.trim() || "Untitled conversation",
                                });
                              } else if (event.key === "Escape") {
                                setRenamingId(null);
                              }
                            }}
                            className="h-7 flex-1"
                          />
                          <button
                            type="button"
                            aria-label="Save name"
                            onClick={() =>
                              renameMutation.mutate({
                                id: conversation.id,
                                title: renameValue.trim() || "Untitled conversation",
                              })
                            }
                          >
                            <Check className="h-3.5 w-3.5 text-muted-foreground hover:text-foreground" />
                          </button>
                          <button
                            type="button"
                            aria-label="Cancel rename"
                            onClick={() => setRenamingId(null)}
                          >
                            <X className="h-3.5 w-3.5 text-muted-foreground hover:text-foreground" />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              openConversation(conversation.id);
                              setHistoryOpen(false);
                            }}
                            className="flex-1 truncate text-left"
                            title={conversation.title ?? "Untitled conversation"}
                          >
                            {conversation.title || "Untitled conversation"}
                          </button>
                          <button
                            type="button"
                            aria-label={
                              conversation.visibility === "organization"
                                ? "Shared with your organization — make private"
                                : "Share with your organization (read-only)"
                            }
                            title={
                              conversation.visibility === "organization"
                                ? "Shared with your organization. Click to make it private."
                                : "Share with your organization, read-only"
                            }
                            className={cn(
                              "shrink-0",
                              conversation.visibility === "organization" ? "block" : "hidden group-hover:block",
                            )}
                            disabled={shareMutation.isPending}
                            onClick={() =>
                              shareMutation.mutate({
                                id: conversation.id,
                                share: conversation.visibility !== "organization",
                              })
                            }
                          >
                            <UsersRound
                              className={cn(
                                "h-3.5 w-3.5",
                                conversation.visibility === "organization"
                                  ? "text-primary"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            />
                          </button>
                          <button
                            type="button"
                            aria-label="Rename conversation"
                            className="hidden shrink-0 group-hover:block"
                            onClick={() => {
                              setRenamingId(conversation.id);
                              setRenameValue(conversation.title ?? "");
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5 text-muted-foreground hover:text-foreground" />
                          </button>
                          <button
                            type="button"
                            aria-label="Delete conversation"
                            className="hidden shrink-0 group-hover:block"
                            onClick={() => setDeleteTarget(conversation)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-destructive" />
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
    </>
  );

  return (
    <div
      className={cn(
        "flex h-full gap-4",
        expanded && "fixed inset-0 z-40 bg-background p-3 md:p-5",
      )}
    >
      <aside
        className={cn(
          "hidden w-64 shrink-0 flex-col gap-3 border-r pr-4",
          showHistory && !expanded && "md:flex",
        )}
      >
        {conversationList}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="page-title">Ask PA Copilot</h1>
            <p className="page-subtitle">
              AI assistance for IBM Planning Analytics engineering. Pick a
              specialist agent to give it TM1 tools.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
          <Tip content={expanded ? "Restore (Esc)" : "Maximize the chat"} side="bottom">
            <button
              type="button"
              onClick={() => setExpanded(!expanded)}
              data-tour="chat-layout"
              aria-label={expanded ? "Restore chat size" : "Maximize chat"}
              aria-pressed={expanded}
              className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {expanded ? (
                <Minimize2 className="size-4" aria-hidden />
              ) : (
                <Maximize2 className="size-4" aria-hidden />
              )}
            </button>
          </Tip>
          {expanded ? null : (
          <>
          <Tip content={showHistory ? "Hide conversations" : "Show conversations"} side="bottom">
            <button
              type="button"
              onClick={() => setShowHistory(!showHistory)}
              aria-label={showHistory ? "Hide conversations" : "Show conversations"}
              aria-pressed={showHistory}
              className="hidden size-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:inline-flex"
            >
              {showHistory ? (
                <PanelLeftClose className="size-4" aria-hidden />
              ) : (
                <PanelLeftOpen className="size-4" aria-hidden />
              )}
            </button>
          </Tip>
          <Tip content={showContext ? "Hide the side panel" : "Show the side panel"} side="bottom">
            <button
              type="button"
              onClick={() => setShowContext(!showContext)}
              aria-label={showContext ? "Hide the side panel" : "Show the side panel"}
              aria-pressed={showContext}
              className="hidden size-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:inline-flex"
            >
              {showContext ? (
                <PanelRightClose className="size-4" aria-hidden />
              ) : (
                <PanelRightOpen className="size-4" aria-hidden />
              )}
            </button>
          </Tip>
          </>
          )}
          {servers.length > 1 ? (
            <Select value={server?.id ?? null} onValueChange={(value) => value && setServer(value)}>
              <Tip content="The TM1 server the agent reads and answers about." side="bottom">
                <SelectTrigger className="w-44" aria-label="TM1 server" data-tour="chat-server">
                  <SelectValue>
                    {(value: string) =>
                      (() => {
                        const chosen = servers.find((c) => c.id === value);
                        return chosen
                          ? `${chosen.name} · ${(chosen.environment ?? "dev").toUpperCase()}`
                          : "TM1 server";
                      })()
                    }
                  </SelectValue>
                </SelectTrigger>
              </Tip>
              <SelectContent className="w-72 max-w-[calc(100vw-2rem)]">
                {servers.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    <span className="block whitespace-normal">
                      <span className="flex items-center gap-1.5">
                        {c.name} <EnvironmentBadge environment={c.environment} />
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {c.address}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
            <Tip content="Earlier conversations. Threads are kept, so you can return to what an agent proposed last week and carry on." side="bottom">
              <DialogTrigger
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[0.8125rem] font-medium md:hidden"
              >
                <History className="size-4" aria-hidden />
                History
              </DialogTrigger>
            </Tip>
            <DialogContent className="left-0 top-0 h-full w-80 max-w-[85vw] translate-x-0 translate-y-0 rounded-none border-r border-border sm:rounded-none">
              <DialogTitle className="sr-only">Conversations</DialogTitle>
              <div className="flex h-full flex-col gap-3 pt-6">{conversationList}</div>
            </DialogContent>
          </Dialog>
          <div
            role="group"
            aria-label="Model"
            data-tour="chat-model"
            className="flex rounded-lg border border-border bg-card p-0.5"
          >
            {MODELS.map((choice) => (
              <Tip key={choice.id} content={choice.help} side="bottom">
                <button
                  type="button"
                  aria-pressed={model === choice.id}
                  onClick={() => chooseModel(choice.id)}
                  className={cn(
                    "rounded-md px-3 py-1 text-[0.8125rem] font-medium transition-colors duration-150",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    model === choice.id
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {choice.label}
                </button>
              </Tip>
            ))}
          </div>
          <Select
            value={agent}
            onValueChange={(value) => setAgent(value ?? NO_AGENT)}
          >
            <SelectTrigger className="w-44" aria-label="Agent" data-tour="chat-agent">
              <SelectValue>
                {(value: string) =>
                  value === NO_AGENT ? "No agent (plain chat)" : titleCase(value)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="w-80 max-w-[calc(100vw-2rem)]">
              <SelectItem value={NO_AGENT}>
                <span className="block whitespace-normal">
                  <span className="block">No agent (plain chat)</span>
                  <span className="block text-xs text-muted-foreground">
                    Answers from general TM1 knowledge only — no tools, no
                    access to your model.
                  </span>
                </span>
              </SelectItem>
              {/* Each agent carries its own description from the backend,
                  so what the list says an agent does is what its prompt
                  and tool list actually are. */}
              {agentsQuery.data?.map((a) => (
                <SelectItem key={a.name} value={a.name}>
                  <span className="block whitespace-normal">
                    <span className="block">{titleCase(a.name)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {a.description}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          </div>
        </div>

        <Card className="flex flex-1 flex-col overflow-hidden">
          <CardContent
            ref={scrollRef}
            data-tour="chat-messages"
            className="flex-1 space-y-4 overflow-y-auto py-4"
          >
            {messages.length === 0 ? (
              <div className="py-10">
                <p className="text-center text-[0.9375rem] text-muted-foreground">
                  What do you want to accomplish?
                </p>
                <div className="mx-auto mt-4 flex max-w-xl flex-wrap justify-center gap-2" data-tour="chat-tasks">
                  {TASKS.map((task) => (
                    <Tip key={task.label} content={task.help} side="bottom">
                      <button
                        type="button"
                        onClick={() => startTask(task)}
                        className="rounded-lg border border-border bg-card px-3 py-1.5 text-[0.8125rem] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {task.label}
                      </button>
                    </Tip>
                  ))}
                </div>
                <p className="mt-4 text-center text-xs text-tertiary-foreground">
                  Each opens the specialist agent for that job and starts the
                  request — you finish it with the cube or process name.
                </p>
              </div>
            ) : (
              messages.map((message, index) => (
                <div
                  key={message.id ?? index}
                  className={cn(
                    "group flex gap-3",
                    message.role === "user" ? "justify-end" : "justify-start",
                  )}
                >
                  {message.role === "assistant" ? (
                    <Bot className="mt-1 h-5 w-5 shrink-0 text-muted-foreground" />
                  ) : null}
                  {message.role === "user" && message.content ? (
                    <div className="mt-1 flex h-fit shrink-0 items-center gap-1 self-center opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        onClick={() => copyMessage(message.content, index)}
                        className="text-muted-foreground hover:text-foreground"
                        aria-label="Copy message"
                      >
                        {copiedIndex === index ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => editMessage(message.content)}
                        className="text-muted-foreground hover:text-foreground"
                        aria-label="Edit message"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : null}
                  <div
                    className={cn(
                      "space-y-1.5",
                      message.charts?.length ? "min-w-0 flex-1" : "max-w-[75%]",
                    )}
                  >
                    {message.attachmentNames?.length ? (
                      <div className="flex flex-wrap justify-end gap-1">
                        {message.attachmentNames.map((name) => (
                          <Badge key={name} variant="outline" className="gap-1">
                            <FileText className="h-3 w-3" />
                            {name}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {message.toolCalls?.length ? (
                      <div className="flex flex-wrap gap-1">
                        {message.toolCalls.map((call, callIndex) => (
                          <ToolChip key={callIndex} call={call} />
                        ))}
                      </div>
                    ) : null}
                    <div
                      className={cn(
                        "rounded-lg px-3 py-2 text-sm [&_pre]:whitespace-pre-wrap",
                        message.role === "user"
                          ? "bg-primary text-primary-foreground"
                          : message.isError
                            ? "bg-destructive/10 text-destructive"
                            : "bg-muted",
                      )}
                    >
                      {message.content ? <Markdown>{message.content}</Markdown> : null}
                      {/* Shown with or without text so far: while the model
                          thinks between tool calls, or plans the final answer,
                          nothing streams for a minute or more, and a bare "…"
                          read as a dead answer. */}
                      {message.role === "assistant" &&
                      isStreaming &&
                      index === messages.length - 1 ? (
                        <p
                          role="status"
                          className={cn(
                            "flex items-center gap-1.5 text-xs text-muted-foreground",
                            message.content && "mt-2",
                          )}
                        >
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {streamActivity}
                        </p>
                      ) : null}
                      {message.stopped ? (
                        <p className="mt-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                          Stopped. Anything a tool had already drafted stays a draft for review.
                        </p>
                      ) : null}
                      {message.interrupted ? (
                        <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-xs">
                          <p className="text-muted-foreground">
                            The connection dropped before this answer finished.
                            The server may still have completed and saved it.
                          </p>
                          {conversationId ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => openConversation(conversationId)}
                            >
                              Reload conversation
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                      {message.role === "assistant" && message.toolCalls?.length ? (
                        <div className="mt-2 border-t border-border/60 pt-2">
                          <EvidenceStrip calls={message.toolCalls} />
                        </div>
                      ) : null}
                      {message.totalTokens || message.route ? (
                        <div className="mt-2 text-xs text-muted-foreground">
                          {message.route ? <span className="block">{routeLine(message.route)}</span> : null}
                          {message.totalTokens ? `${number(message.totalTokens)} tokens` : null}
                        </div>
                      ) : null}
                      {message.role === "assistant" &&
                      message.content &&
                      voice.canSpeak &&
                      !(isStreaming && index === messages.length - 1) ? (
                        <button
                          type="button"
                          onClick={() => toggleReadAloud(message.content, index)}
                          className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                          aria-label={
                            readingNow === index ? "Stop reading aloud" : "Read aloud"
                          }
                        >
                          {readingNow === index ? (
                            <VolumeX className="h-3.5 w-3.5" />
                          ) : (
                            <Volume2 className="h-3.5 w-3.5" />
                          )}
                          {readingNow === index ? "Stop" : "Listen"}
                        </button>
                      ) : null}
                      {message.role === "assistant" &&
                      message.content &&
                      !message.isError &&
                      !(isStreaming && index === messages.length - 1) ? (
                        <TeachAssistant
                          conversationId={conversationId}
                          connectionId={server?.id ?? null}
                          connectionName={server?.name ?? null}
                        />
                      ) : null}
                    </div>
                    {message.charts?.map((chart) => (
                      <ChatChartCard key={chart.executionId} chart={chart} />
                    ))}
                  </div>
                  {message.role === "assistant" && message.content ? (
                    <button
                      type="button"
                      onClick={() => copyMessage(message.content, index)}
                      className="mt-1 h-fit shrink-0 self-center text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100"
                      aria-label="Copy message"
                    >
                      {copiedIndex === index ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  ) : null}
                  {message.role === "user" ? (
                    <User className="mt-1 h-5 w-5 shrink-0 text-muted-foreground" />
                  ) : null}
                </div>
              ))
            )}
          </CardContent>
          <div className="border-t p-4">
            {pendingAttachments.length ? (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {pendingAttachments.map((a) => (
                  <Badge key={a.filename} variant="secondary" className="gap-1">
                    <FileText className="h-3 w-3" />
                    {a.filename}
                    <button
                      type="button"
                      aria-label={`Remove ${a.filename}`}
                      onClick={() => removeAttachment(a.filename)}
                    >
                      <X className="h-3 w-3 hover:text-destructive" />
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}
            {/* Voice status, above the composer. The hook tracks these
                states; without rendering them a blocked microphone was
                silent — the button simply did nothing and the user had
                no way to learn why. Caught by a test, not by reading. */}
            {task || newTaskNext ? (
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs" data-tour="chat-task">
                {newTaskNext ? (
                  <span className="text-muted-foreground">Your next message starts a new task.</span>
                ) : task ? (
                  <span className="text-muted-foreground">
                    Task: <span className="font-medium text-foreground">{task.title}</span>
                    {" · "}
                    {TASK_STATUS_LABEL[task.status] ?? task.status.replaceAll("_", " ")}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="underline underline-offset-2"
                  onClick={() => setNewTaskNext((v) => !v)}
                  disabled={isStreaming}
                >
                  {newTaskNext ? "Keep the current task" : "New task"}
                </button>
              </div>
            ) : null}
            {turnState === "paused" ? (
              <p role="status" aria-live="polite" className="mb-2 text-xs font-medium text-warning" data-tour="chat-voice-state">
                {turnMessage}
              </p>
            ) : handsFree ? (
              <p aria-live="polite" className="mb-2 flex flex-wrap items-center gap-1.5 text-xs font-medium text-primary" data-tour="chat-voice-state">
                <span
                  className={cn(
                    "inline-block size-2 rounded-full",
                    turnState === "listening" && voice.state === "listening"
                      ? "animate-pulse bg-destructive"
                      : "bg-primary",
                  )}
                  aria-hidden
                />
                {voiceLabel()} · Say “stop” to end.
                {turnState === "speaking" ? (
                  <button
                    type="button"
                    className="ml-1 underline underline-offset-2"
                    onClick={() => turnsRef.current?.interrupt()}
                  >
                    Interrupt and speak
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ml-1 underline underline-offset-2"
                  onClick={() => turnsRef.current?.pauseByUser()}
                  aria-label="Pause hands-free conversation"
                >
                  Pause
                </button>
              </p>
            ) : voice.errorMessage ? (
              <p role="alert" className="mb-2 text-xs text-destructive">
                {voice.errorMessage}
              </p>
            ) : voice.state === "listening" ? (
              <p aria-live="polite" className="text-muted-foreground mb-2 text-xs">
                Listening…
              </p>
            ) : voice.state === "requesting-permission" ? (
              <p aria-live="polite" className="text-muted-foreground mb-2 text-xs">
                Waiting for microphone permission…
              </p>
            ) : voice.state === "speaking" ? (
              <p aria-live="polite" className="text-muted-foreground mb-2 text-xs">
                Speaking — press stop to interrupt.
              </p>
            ) : null}

            <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_ATTACHMENT_EXTENSIONS.join(",")}
              className="hidden"
              onChange={(event) => {
                handleFilesSelected(event.target.files);
                event.target.value = "";
              }}
            />
            <Tip content="Attach up to 5 files (PDF, JPG, PNG, DOCX, or a TI process as .pro / .txt; 15 MB each). The model reads them directly — a screenshot of an error, a page of a spec, or a local copy of a process to compare with the server.">
              <Button
                type="button"
                variant="outline"
                onClick={() => fileInputRef.current?.click()}
                disabled={isStreaming}
                data-tour="chat-attach"
                aria-label="Attach files"
              >
                <Paperclip className="h-4 w-4" />
              </Button>
            </Tip>
            <Textarea
              ref={inputRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
              placeholder="What do you want to accomplish?"
              className="min-h-[44px] flex-1 resize-none"
              aria-label="Message"
              data-tour="chat-input"
              disabled={isStreaming}
            />
            {voice.isSupported ? (
              <Tip
                content={
                  voice.state === "requesting-permission"
                    ? "Waiting for microphone permission."
                    : isListening
                      ? "Listening. Click to stop; what you said lands in the box for you to check before sending."
                      : "Dictate your question. It is transcribed into the box — nothing is sent until you press Send — and the answer is read back aloud."
                }
              >
                <Button
                  type="button"
                  variant={isListening ? "destructive" : "outline"}
                  onClick={toggleListening}
                  disabled={isStreaming || handsFree}
                  data-tour="voice-input"
                  aria-label={isListening ? "Stop voice input" : "Start voice input"}
                >
                  {isListening ? (
                    <MicOff className="h-4 w-4 animate-pulse" />
                  ) : (
                    <Mic className="h-4 w-4" />
                  )}
                </Button>
              </Tip>
            ) : null}

            {voice.isSupported ? (
              <Tip
                content={
                  handsFree
                    ? "Hands-free is on: I send when you stop talking, read the answer aloud and listen again. Say \u201cstop\u201d or click to end."
                    : "Hands-free conversation: just talk. I send when you stop, answer aloud and listen again — no Send button."
                }
              >
                <Button
                  type="button"
                  variant={handsFree ? "default" : "outline"}
                  onClick={toggleHandsFree}
                  data-tour="chat-hands-free"
                  aria-pressed={handsFree}
                  aria-label={
                    turnState === "paused"
                      ? "Resume hands-free conversation"
                      : handsFree
                        ? "Stop hands-free conversation"
                        : "Start hands-free conversation"
                  }
                >
                  <Headphones className={cn("h-4 w-4", handsFree && "animate-pulse")} />
                </Button>
              </Tip>
            ) : null}

            {/* Only while there is something to interrupt. A permanently
                visible stop button is a control that does nothing most
                of the time. */}
            {voice.state === "speaking" ? (
              <Tip content="Stop reading the answer aloud.">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => (handsFree ? turnsRef.current?.interrupt() : voice.stopSpeaking())}
                  aria-label="Stop speaking"
                >
                  <Square className="h-4 w-4" />
                </Button>
              </Tip>
            ) : null}

            {voice.canSpeak ? (
              <Tip
                content={
                  voice.isMuted
                    ? "Spoken answers are muted. Click to have answers to dictated questions read aloud again."
                    : "Answers to dictated questions are read aloud, sentence by sentence as they arrive. Click to mute."
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={voice.toggleMuted}
                  aria-label={
                    voice.isMuted ? "Unmute spoken answers" : "Mute spoken answers"
                  }
                  aria-pressed={voice.isMuted}
                >
                  {voice.isMuted ? (
                    <VolumeX className="h-4 w-4" />
                  ) : (
                    <Volume2 className="h-4 w-4" />
                  )}
                </Button>
              </Tip>
            ) : null}
            {isStreaming ? (
              <Tip content="Stop the answer (Esc). What has arrived is kept.">
              <Button
                variant="destructive"
                onClick={stop}
                aria-label="Stop generating"
                data-tour="chat-stop"
              >
                <Square className="h-4 w-4 fill-current" />
              </Button>
              </Tip>
            ) : handsFree && !input.trim() && pendingAttachments.length === 0 ? null : (
              <Tip content="Send (Enter). Shift+Enter starts a new line.">
              <Button
                onClick={() => send()}
                disabled={!input.trim() && pendingAttachments.length === 0}
                aria-label="Send message"
              >
                <Send className="h-4 w-4" />
              </Button>
              </Tip>
            )}
            </div>
          </div>
        </Card>
      </div>

      {/* Context panel: secondary, so it yields first as the screen narrows. */}
      <aside
        className={cn(
          "hidden w-72 shrink-0 space-y-4 overflow-y-auto border-l pl-4",
          showContext && !expanded && "xl:block",
        )}
      >
        <div data-tour="chat-model-objects">
          <h2 className="mb-2 text-sm font-semibold">Metadata Explorer</h2>
          <ModelObjectsPanel connectionId={server?.id ?? null} onPick={insertObjectName} />
        </div>

        <Separator />

        <details data-tour="chat-agent-panel" className="group">
          <summary className="mb-2 cursor-pointer text-sm font-semibold">
            Agent{selectedAgent ? ` · ${titleCase(selectedAgent.name)}` : ""}
          </summary>
          {selectedAgent ? (
            <Card>
              <CardContent className="space-y-2 py-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    {titleCase(selectedAgent.name)}
                  </span>
                  <Badge variant="secondary">
                    up to {selectedAgent.max_tool_rounds} rounds
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {selectedAgent.description}
                </p>
                {selectedAgent.tool_names?.length ? (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">
                      Allowed tools — click one to start a prompt
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {selectedAgent.tool_names.map((tool) => (
                        <button
                          key={tool}
                          type="button"
                          onClick={() => insertToolPrompt(tool)}
                        >
                          <Badge
                            variant="outline"
                            className="cursor-pointer text-xs hover:bg-accent"
                          >
                            {tool}
                          </Badge>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {selectedAgent.safety_notes?.length ? (
                  <div>
                    <p className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                      <ShieldAlert className="h-3 w-3" />
                      Safety rules
                    </p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                      {selectedAgent.safety_notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ) : (
            <p className="text-xs text-muted-foreground">
              Select a specialist agent to see its allowed tools and safety
              rules.
            </p>
          )}
        </details>

        <Separator />

        <div data-tour="chat-timeline">
          <h2 className="mb-2 text-sm font-semibold">Tool Execution Timeline</h2>
          {!conversationId ? (
            <p className="text-xs text-muted-foreground">
              Tool calls in this conversation will appear here once you send a
              message.
            </p>
          ) : toolExecutionsQuery.isError ? (
            <p className="text-xs text-destructive">
              Failed to load tool executions.
            </p>
          ) : toolExecutionsQuery.isPending ? (
            <div className="space-y-1.5">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
            </div>
          ) : !toolExecutionsQuery.data?.length ? (
            <p className="text-xs text-muted-foreground">
              No tool calls in this conversation yet.
            </p>
          ) : (
            <ul className="space-y-2">
              {toolExecutionsQuery.data.map((execution) => {
                const changeId = draftChangeId(execution);

                return (
                  <li key={execution.id} className="text-xs">
                    <div className="flex items-center gap-1.5">
                      {execution.status === "success" ? (
                        <Check className="h-3 w-3 shrink-0 text-primary" />
                      ) : (
                        <X className="h-3 w-3 shrink-0 text-destructive" />
                      )}
                      <span className="font-medium">{execution.tool_name}</span>
                      <span className="ml-auto text-muted-foreground">
                        {execution.duration_ms}ms
                      </span>
                    </div>
                    {execution.error_message ? (
                      <p className="pl-4.5 text-destructive">
                        {execution.error_message}
                      </p>
                    ) : execution.result_summary ? (
                      <p className="pl-4.5 text-muted-foreground">
                        {execution.result_summary}
                      </p>
                    ) : null}
                    {changeId ? (
                      <div className="mt-1.5 pl-4.5">
                        <ChangeActionCard
                          connectionId={execution.arguments.connection_id as string}
                          changeId={changeId}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <Separator />

        <div data-tour="chat-referenced">
          <h2 className="mb-2 text-sm font-semibold">Referenced Objects</h2>
          {!referenced.length ? (
            <p className="text-xs text-muted-foreground">
              TM1 objects the AI has looked up will appear here.
            </p>
          ) : (
            <div className="flex flex-wrap gap-1">
              {referenced.map((object) => (
                <Badge
                  key={object.label}
                  variant="outline"
                  title={object.toolName}
                  className="text-xs"
                >
                  {object.label}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </aside>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete &quot;{deleteTarget?.title ?? "Untitled conversation"}&quot;?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the conversation and its message
              history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
