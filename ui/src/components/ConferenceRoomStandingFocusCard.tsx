import { useEffect, useState } from "react";
import type { Issue } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { createIssueDetailPath } from "../lib/issueDetailBreadcrumb";
import { Link } from "react-router-dom";

type RoomTopicSummary = {
  headline: string;
  detail?: string;
  source: "proposal" | "conversation" | "empty";
};

export function ConferenceRoomStandingFocusCard({
  standingIssue,
  standingIssueLoading,
  topic,
  canRelink,
  relinkPending,
  onRelink,
  searchIssues,
}: {
  standingIssue: Issue | null;
  standingIssueLoading: boolean;
  topic: RoomTopicSummary;
  canRelink: boolean;
  relinkPending: boolean;
  onRelink: (issueId: string) => void;
  searchIssues: (query: string) => Promise<Issue[]>;
}) {
  const [relinkOpen, setRelinkOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Issue[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!relinkOpen) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    void searchIssues(trimmed)
      .then((issues) => {
        if (!cancelled) setResults(issues);
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query, relinkOpen, searchIssues]);

  return (
    <>
      <div className="border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold">Room focus</h2>
            {standingIssueLoading ? (
              <p className="mt-1 text-xs text-muted-foreground">Loading focus issue…</p>
            ) : standingIssue ? (
              <Link
                to={createIssueDetailPath(standingIssue.identifier ?? standingIssue.id)}
                className="mt-1 block text-sm font-medium leading-snug text-foreground hover:underline"
              >
                {standingIssue.identifier ? `${standingIssue.identifier} · ` : ""}
                {standingIssue.title}
              </Link>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">No standing issue linked.</p>
            )}
          </div>
          {canRelink ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled={relinkPending}
              onClick={() => setRelinkOpen(true)}
            >
              Relink
            </Button>
          ) : null}
        </div>

        <div className="mt-3 border-t border-border/60 pt-3">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Now discussing
          </p>
          <p className="mt-1 text-sm font-medium leading-snug text-foreground">{topic.headline}</p>
          {topic.detail ? (
            <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
              {topic.detail}
            </p>
          ) : null}
        </div>
      </div>

      <Dialog open={relinkOpen} onOpenChange={setRelinkOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Relink room focus</DialogTitle>
            <DialogDescription>
              Choose the issue this Conference Room is in service of. In motion work lists child
              tasks under this issue.
            </DialogDescription>
          </DialogHeader>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by title or identifier…"
            autoFocus
          />
          <div className="max-h-64 space-y-1 overflow-y-auto">
            {searching ? (
              <p className="text-xs text-muted-foreground">Searching…</p>
            ) : query.trim().length < 2 ? (
              <p className="text-xs text-muted-foreground">Type at least 2 characters.</p>
            ) : results.length === 0 ? (
              <p className="text-xs text-muted-foreground">No issues found.</p>
            ) : (
              results.map((issue) => (
                <button
                  key={issue.id}
                  type="button"
                  className="flex w-full flex-col rounded-md border border-border px-3 py-2 text-left text-sm transition-colors hover:bg-accent/50"
                  disabled={relinkPending}
                  onClick={() => {
                    onRelink(issue.id);
                    setRelinkOpen(false);
                    setQuery("");
                  }}
                >
                  <span className="font-medium">{issue.title}</span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {issue.identifier ?? issue.id.slice(0, 8)}
                  </span>
                </button>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
