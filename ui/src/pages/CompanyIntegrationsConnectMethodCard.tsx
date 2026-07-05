import type { LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function ConnectMethodCard({
  selected,
  icon: Icon,
  title,
  description,
  recommended,
  onSelect,
}: {
  selected: boolean;
  icon: LucideIcon;
  title: string;
  description: string;
  recommended?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex h-full flex-col gap-3 rounded-lg border p-4 text-left transition-colors",
        "hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-foreground/30 bg-muted/30 shadow-sm"
          : "border-border bg-background",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div
          className={cn(
            "rounded-md border p-2",
            selected ? "border-foreground/20 bg-background" : "border-border",
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
        </div>
        {recommended ? (
          <Badge variant="secondary" className="shrink-0 text-[10px] font-medium uppercase tracking-wide">
            Recommended
          </Badge>
        ) : null}
      </div>
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{title}</span>
          <span
            aria-hidden
            className={cn(
              "ml-auto h-3.5 w-3.5 shrink-0 rounded-full border",
              selected ? "border-foreground bg-foreground" : "border-muted-foreground/40",
            )}
          />
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
    </button>
  );
}
