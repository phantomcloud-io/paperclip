import type { CostInsight, CostInsightSummaryResult } from "@paperclipai/shared";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "../lib/utils";

function spendChangeInsight(insights: CostInsight[]): CostInsight | undefined {
  return insights.find((insight) => insight.kind === "spend_change");
}

function collectInsightBullets(insights: CostInsight[]): string[] {
  const bullets: string[] = [];
  for (const insight of insights) {
    if (insight.kind === "spend_change") continue;
    if (insight.kind === "dimension_breakdown" && insight.drivers) {
      for (const driver of insight.drivers) {
        bullets.push(`${driver.name} = ${driver.sharePercent}% of spend`);
      }
      continue;
    }
    if (insight.kind === "top_driver") {
      bullets.push(insight.headline);
    }
  }
  return bullets;
}

function SpendChangeIcon({ insight }: { insight: CostInsight }) {
  const delta = insight.deltaCents ?? 0;
  if (delta > 0) return <TrendingUp className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />;
  if (delta < 0) return <TrendingDown className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
  return <Minus className="h-5 w-5 shrink-0 text-muted-foreground" />;
}

export function CostInsightWhyCard({
  data,
  isLoading,
  error,
  showUnavailable,
}: {
  data?: CostInsightSummaryResult;
  isLoading?: boolean;
  error?: Error | null;
  showUnavailable?: boolean;
}) {
  if (showUnavailable) {
    return (
      <Card className="border-border/70 bg-(image:--gradient-extract-2)">
        <CardHeader className="px-5 pt-5 pb-2">
          <div className="text-(length:--text-micro) uppercase tracking-(--tracking-eyebrow) text-muted-foreground">
            Why did spend change?
          </div>
          <CardTitle className="text-base">Pick a bounded date range</CardTitle>
          <CardDescription>
            Insights compare this period to the prior window of equal length. All-time ranges are not supported yet.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (isLoading) {
    return (
      <Card className="border-border/70 bg-(image:--gradient-extract-2)">
        <CardHeader className="px-5 pt-5 pb-2">
          <div className="text-(length:--text-micro) uppercase tracking-(--tracking-eyebrow) text-muted-foreground">
            Why did spend change?
          </div>
          <CardTitle className="text-base">Loading insights…</CardTitle>
        </CardHeader>
        <CardContent className="px-5 pb-5 pt-0">
          <div className="h-16 animate-pulse rounded-md bg-muted/60" />
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="border-destructive/30">
        <CardHeader className="px-5 pt-5 pb-2">
          <CardTitle className="text-base text-destructive">Could not load cost insights</CardTitle>
          <CardDescription>{error.message}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const insights = data?.insights ?? [];
  const spendChange = spendChangeInsight(insights);
  const bullets = collectInsightBullets(insights);
  const headline = spendChange?.headline ?? "No spend insights yet";
  const isEmpty =
    headline === "No spend in this period" ||
    (bullets.length === 0 && headline !== "New spend this period");

  return (
    <Card className="border-border/70 bg-(image:--gradient-extract-2)">
      <CardHeader className="px-5 pt-5 pb-2">
        <div className="text-(length:--text-micro) uppercase tracking-(--tracking-eyebrow) text-muted-foreground">
          Why did spend change?
        </div>
        <CardDescription>Compared to the prior period of equal length.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 pt-0">
        <div className="flex items-start gap-3">
          {spendChange ? <SpendChangeIcon insight={spendChange} /> : null}
          <div className="min-w-0">
            <p className={cn("text-lg font-semibold leading-snug", isEmpty && "text-muted-foreground")}>
              {headline}
            </p>
            {spendChange?.detail && !isEmpty ? (
              <p className="mt-1 text-sm text-muted-foreground">{spendChange.detail}</p>
            ) : null}
          </div>
        </div>

        {bullets.length > 0 ? (
          <ul className="space-y-2 border-t border-border/60 pt-4 text-sm leading-6">
            {bullets.map((bullet) => (
              <li key={bullet} className="flex gap-2">
                <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-muted-foreground" aria-hidden />
                <span>{bullet}</span>
              </li>
            ))}
          </ul>
        ) : isEmpty ? (
          <p className="text-sm text-muted-foreground">
            Not enough history yet — check back after a few runs in this period.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
