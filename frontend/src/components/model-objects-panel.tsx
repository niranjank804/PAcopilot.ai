"use client";

import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { apiRequest } from "@/lib/api-client";
import { cn } from "@/lib/utils";

/** The object kinds the side panel lists, with their list endpoints. */
const KINDS = [
  { key: "cubes", label: "Cubes" },
  { key: "dimensions", label: "Dimensions" },
  { key: "processes", label: "Processes" },
  { key: "chores", label: "Chores" },
] as const;

type Kind = (typeof KINDS)[number]["key"];

/** At most this many names are drawn; the search narrows the rest. */
const SHOWN = 200;

/**
 * The selected server's cubes, dimensions, processes and chores, beside the
 * chat: what the user would otherwise switch to the Metadata Explorer to
 * look up while writing a prompt. Clicking a name puts it in the prompt.
 *
 * The queries share their keys with the Metadata Explorer, so opening one
 * page after the other reads from the same cache.
 */
export function ModelObjectsPanel({
  connectionId,
  onPick,
}: {
  connectionId: string | null;
  onPick: (name: string) => void;
}) {
  const [kind, setKind] = useState<Kind>("cubes");
  const [search, setSearch] = useState("");

  const namesQuery = useQuery({
    queryKey: [`tm1-${kind}`, connectionId],
    queryFn: () => apiRequest<string[]>(`/tm1/connections/${connectionId}/${kind}`),
    enabled: connectionId !== null,
  });

  if (connectionId === null) {
    return (
      <p className="text-xs text-muted-foreground">
        No TM1 connection yet.{" "}
        <Link href="/connections" className="underline underline-offset-2">
          Add one
        </Link>{" "}
        to browse its cubes, dimensions, processes and chores here.
      </p>
    );
  }

  const term = search.trim().toLowerCase();
  // Control objects (}Clients, }ElementAttributes_…) are listed last.
  const names = (namesQuery.data ?? [])
    .filter((name) => !term || name.toLowerCase().includes(term))
    .sort((a, b) => Number(a.startsWith("}")) - Number(b.startsWith("}")) || a.localeCompare(b));

  return (
    <div className="space-y-2" data-testid="model-objects-panel">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Object type">
        {KINDS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={kind === key}
            onClick={() => setKind(key)}
            className={cn(
              "rounded-md border px-2 py-0.5 text-xs",
              kind === key
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={`Search ${kind}`}
          aria-label={`Search ${kind}`}
          className="h-8 pl-7 text-xs"
        />
      </div>

      {namesQuery.isPending ? (
        <div className="space-y-1.5">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-full" />
        </div>
      ) : namesQuery.isError ? (
        <p className="text-xs text-destructive">Couldn&apos;t load the {kind}.</p>
      ) : names.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {term ? `No ${kind} match “${search.trim()}”.` : `No ${kind} on this server.`}
        </p>
      ) : (
        <>
          <ul className="max-h-80 space-y-0.5 overflow-y-auto pr-1">
            {names.slice(0, SHOWN).map((name) => (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => onPick(name)}
                  title="Add to the prompt"
                  className={cn(
                    "w-full truncate rounded px-1.5 py-0.5 text-left text-xs hover:bg-accent",
                    name.startsWith("}") && "text-muted-foreground",
                  )}
                >
                  {name}
                </button>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-muted-foreground">
            {names.length > SHOWN
              ? `Showing ${SHOWN} of ${names.length} — search to narrow.`
              : `${names.length} ${kind}. Click a name to add it to the prompt.`}
          </p>
        </>
      )}

      <Link
        href={`/metadata?connection=${connectionId}`}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      >
        <ExternalLink className="size-3" aria-hidden />
        Open in Metadata Explorer
      </Link>
    </div>
  );
}
