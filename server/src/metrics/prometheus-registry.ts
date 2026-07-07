type LabelSet = Record<string, string>;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatLabels(labels: LabelSet): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  const body = entries
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",");
  return `{${body}}`;
}

function labelKey(labels: LabelSet): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("|");
}

function labelsFromKey(key: string): LabelSet {
  if (!key) return {};
  return Object.fromEntries(
    key.split("|").map((part) => {
      const idx = part.indexOf("=");
      return [part.slice(0, idx), part.slice(idx + 1)];
    }),
  );
}

export class CounterMetric {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: LabelSet, amount = 1) {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + amount);
  }

  set(labels: LabelSet, value: number) {
    this.values.set(labelKey(labels), Math.max(0, value));
  }

  snapshot(): Array<{ labels: LabelSet; value: number }> {
    return Array.from(this.values.entries()).map(([key, value]) => ({
      labels: labelsFromKey(key),
      value,
    }));
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [key, value] of this.values.entries()) {
      const labels = Object.fromEntries(
        key.split("|").map((part) => {
          const idx = part.indexOf("=");
          return [part.slice(0, idx), part.slice(idx + 1)];
        }),
      );
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

export class GaugeMetric {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  set(labels: LabelSet, value: number) {
    this.values.set(labelKey(labels), value);
  }

  snapshot(): Array<{ labels: LabelSet; value: number }> {
    return Array.from(this.values.entries()).map(([key, value]) => ({
      labels: labelsFromKey(key),
      value,
    }));
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const [key, value] of this.values.entries()) {
      const labels = Object.fromEntries(
        key.split("|").map((part) => {
          const idx = part.indexOf("=");
          return [part.slice(0, idx), part.slice(idx + 1)];
        }),
      );
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

export class HistogramMetric {
  private readonly buckets: number[];
  private readonly observations = new Map<
    string,
    { bucketCounts: number[]; sum: number; count: number }
  >();

  constructor(
    readonly name: string,
    readonly help: string,
    buckets: number[] = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000],
  ) {
    this.buckets = [...buckets].sort((a, b) => a - b);
  }

  observe(labels: LabelSet, valueMs: number) {
    const key = labelKey(labels);
    const current = this.observations.get(key) ?? {
      bucketCounts: this.buckets.map(() => 0),
      sum: 0,
      count: 0,
    };
    current.sum += valueMs;
    current.count += 1;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (valueMs <= this.buckets[i]!) current.bucketCounts[i]! += 1;
    }
    this.observations.set(key, current);
  }

  snapshot(): Array<{ labels: LabelSet; sum: number; count: number }> {
    return Array.from(this.observations.entries()).map(([key, observation]) => ({
      labels: labelsFromKey(key),
      sum: observation.sum,
      count: observation.count,
    }));
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [key, observation] of this.observations.entries()) {
      const labels = Object.fromEntries(
        key.split("|").map((part) => {
          const idx = part.indexOf("=");
          return [part.slice(0, idx), part.slice(idx + 1)];
        }),
      );
      let cumulative = 0;
      for (let i = 0; i < this.buckets.length; i += 1) {
        cumulative += observation.bucketCounts[i]!;
        lines.push(
          `${this.name}_bucket${formatLabels({ ...labels, le: String(this.buckets[i]) })} ${cumulative}`,
        );
      }
      lines.push(`${this.name}_bucket${formatLabels({ ...labels, le: "+Inf" })} ${observation.count}`);
      lines.push(`${this.name}_sum${formatLabels(labels)} ${observation.sum}`);
      lines.push(`${this.name}_count${formatLabels(labels)} ${observation.count}`);
    }
    return lines;
  }
}

export class PrometheusRegistry {
  private readonly metrics: Array<CounterMetric | GaugeMetric | HistogramMetric> = [];

  counter(name: string, help: string) {
    const metric = new CounterMetric(name, help);
    this.metrics.push(metric);
    return metric;
  }

  gauge(name: string, help: string) {
    const metric = new GaugeMetric(name, help);
    this.metrics.push(metric);
    return metric;
  }

  histogram(name: string, help: string, buckets?: number[]) {
    const metric = new HistogramMetric(name, help, buckets);
    this.metrics.push(metric);
    return metric;
  }

  render(): string {
    return this.metrics.flatMap((metric) => metric.render()).join("\n") + "\n";
  }
}
