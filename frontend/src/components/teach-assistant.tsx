"use client";

import { useMutation } from "@tanstack/react-query";
import { GraduationCap } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, apiRequest } from "@/lib/api-client";

type Saved = { status: "approved" | "proposed" | string };

/**
 * "Teach it for next time" under an answer: the correction becomes an
 * engineering-memory entry, which every later conversation in the
 * organization is given. Someone with knowledge rights vouches by writing it
 * (approved at once); anyone else's waits for approval on the Engineering
 * Memory page, so one person cannot change how the assistant answers
 * everyone without review.
 */
export function TeachAssistant({
  conversationId,
  connectionId,
  connectionName,
}: {
  conversationId: string | null;
  connectionId: string | null;
  connectionName: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [onlyThisServer, setOnlyThisServer] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);

  const save = useMutation({
    mutationFn: () =>
      apiRequest<Saved>("/knowledge/memory", {
        method: "POST",
        body: {
          kind: "convention",
          text: text.trim(),
          connection_id: onlyThisServer && connectionId ? connectionId : undefined,
          rationale: conversationId
            ? `Correction to an assistant answer in conversation ${conversationId}.`
            : "Correction to an assistant answer.",
        },
      }),
    onSuccess: (result) => {
      setSaved(result);
      setOpen(false);
      setText("");
    },
  });

  if (saved) {
    return (
      <p className="mt-2 text-xs text-muted-foreground" role="status">
        {saved.status === "approved" ? (
          <>Saved. Every answer for your organization follows it from now on.</>
        ) : (
          <>
            Sent for approval. It applies once someone with knowledge rights approves it on the{" "}
            <Link href="/memory" className="underline underline-offset-2">
              Engineering Memory
            </Link>{" "}
            page.
          </>
        )}
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <GraduationCap className="h-3.5 w-3.5" aria-hidden />
        Teach it for next time
      </button>
    );
  }

  const error =
    save.error instanceof ApiError && save.error.status === 403
      ? "You don't have rights to add engineering memory. Ask an admin for knowledge access."
      : save.error
        ? "Couldn't save it. Try again."
        : null;

  return (
    <form
      className="mt-2 space-y-2 border-t border-border/60 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) save.mutate();
      }}
    >
      <label htmlFor="teach-text" className="block text-xs font-medium">
        What should it always do differently?
      </label>
      <Textarea
        id="teach-text"
        value={text}
        maxLength={1000}
        onChange={(event) => setText(event.target.value)}
        placeholder="e.g. Never hardcode a version or month element in TI; take it as a parameter (pVersion, pMonth)."
        className="min-h-16 text-xs"
        autoFocus
      />
      {connectionId ? (
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={onlyThisServer}
            onChange={(event) => setOnlyThisServer(event.target.checked)}
          />
          Only for {connectionName ?? "this server"}
        </label>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" className="h-7 text-xs" disabled={!text.trim() || save.isPending}>
          {save.isPending ? "Saving..." : "Save as a standing rule"}
        </Button>
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
