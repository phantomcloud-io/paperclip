import { cn } from "../lib/utils";

export type ConferenceRoomMentionOption = {
  id: string;
  label: string;
  description: string | null;
  insertText: string;
  searchTerms: string[];
};

export function detectMentionState(
  value: string,
  cursor: number,
): { query: string; start: number } | null {
  const before = value.slice(0, cursor);
  const atIndex = before.lastIndexOf("@");
  if (atIndex < 0) return null;
  if (atIndex > 0 && !/\s/.test(before[atIndex - 1]!)) return null;
  const query = before.slice(atIndex + 1);
  if (/\s/.test(query)) return null;
  return { query, start: atIndex };
}

export function ConferenceRoomMentionMenu({
  options,
  activeIndex,
  onSelect,
}: {
  options: ConferenceRoomMentionOption[];
  activeIndex: number;
  onSelect: (option: ConferenceRoomMentionOption) => void;
}) {
  if (options.length === 0) return null;

  return (
    <div className="absolute bottom-full left-0 right-0 z-20 mb-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md">
      {options.map((option, index) => (
        <button
          key={option.id}
          type="button"
          className={cn(
            "flex w-full flex-col rounded-md px-2.5 py-2 text-left text-sm",
            index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
          )}
          onMouseDown={(event) => {
            event.preventDefault();
            onSelect(option);
          }}
        >
          <span className="font-medium">{option.label}</span>
          {option.description ? (
            <span className="line-clamp-2 text-xs text-muted-foreground">{option.description}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
