// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { SERVER_NAME, SERVER_VERSION } from './server.js';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const DEFAULT_DURATION_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export type MetricType = 'counter' | 'gauge' | 'histogram';

export type LabelValues<L extends string = string> = Record<L, string>;

export type HttpRouteLabel = 'mcp' | 'artifacts' | 'health' | 'ready' | 'metrics' | 'unmatched';

export type HttpRejectionReason =
  | 'host'
  | 'origin'
  | 'auth'
  | 'metrics_auth'
  | 'concurrency'
  | 'bad_request'
  | 'body_timeout'
  | 'not_found'
  | 'method_not_allowed';

export type ToolCallOutcome = 'ok' | 'error';

export type ArtifactOpOutcome = 'ok' | 'miss' | 'error';

export interface ObserveArtifactOpInput {
  backend: string;
  op: 'put' | 'get' | 'delete' | 'ping';
  outcome: ArtifactOpOutcome;
  durationSeconds: number;
}

export interface NormalizeHttpRouteOptions {
  mcpPath: string;
  artifactsEnabled?: boolean;
  metricsEnabled?: boolean;
  metricsPath?: string;
  healthPath?: string;
}

export interface MetricOptions<L extends string = never> {
  name: string;
  help: string;
  labelNames?: readonly L[];
}

export interface HistogramOptions<L extends string = never> extends MetricOptions<L> {
  buckets?: readonly number[];
}

export interface HistogramBucketSnapshot {
  le: number;
  count: number;
}

export interface HistogramSnapshot {
  buckets: HistogramBucketSnapshot[];
  count: number;
  sum: number;
}

export interface PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly type: MetricType;
  readonly labelNames: readonly string[];
  render(): string;
}

export interface ObserveHttpRequestInput {
  method: string;
  route: HttpRouteLabel;
  status: number | string;
  durationSeconds: number;
}

export interface ObserveToolCallInput {
  tool: string;
  outcome: ToolCallOutcome;
  durationSeconds: number;
}

export interface ObserveUpstreamRequestInput {
  method: string;
  endpoint: string;
  status?: number | string;
  outcome: string;
  durationSeconds: number;
}

export interface MetricsRegistryOptions {
  collectProcessMetrics?: boolean;
  serverName?: string;
  serverVersion?: string;
}

/**
 * Normalize an inbound HTTP pathname to a bounded Prometheus route label so
 * arbitrary unknown paths cannot cause label cardinality explosion.
 */
export function normalizeHttpRoute(
  pathname: string,
  options: NormalizeHttpRouteOptions,
): HttpRouteLabel {
  if (pathname === options.mcpPath) {
    return 'mcp';
  }
  if (options.artifactsEnabled) {
    const artifactsBase = options.mcpPath === '/' ? '/artifacts' : `${options.mcpPath}/artifacts`;
    if (pathname === artifactsBase || pathname.startsWith(`${artifactsBase}/`)) {
      return 'artifacts';
    }
  }
  const healthPath = options.healthPath ?? '/health';
  if (options.mcpPath !== healthPath && pathname === healthPath) {
    return 'health';
  }
  if (options.mcpPath !== '/ready' && pathname === '/ready') {
    return 'ready';
  }
  if (options.metricsEnabled && options.metricsPath && pathname === options.metricsPath) {
    return 'metrics';
  }
  return 'unmatched';
}

/**
 * Escape a Prometheus v0.0.4 label value (`\`, `"`, and `\n`).
 */
export function escapeLabelValue(value: string): string {
  return value.replace(/[\\"\n]/g, (ch) => {
    switch (ch) {
      case '\\':
        return '\\\\';
      case '"':
        return '\\"';
      case '\n':
        return '\\n';
      default:
        return ch;
    }
  });
}

function escapeHelpText(help: string): string {
  return help.replace(/[\\\n\r]/g, (ch) => {
    switch (ch) {
      case '\\':
        return '\\\\';
      case '\n':
        return '\\n';
      case '\r':
        return '';
      default:
        return ch;
    }
  });
}

function formatPrometheusNumber(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Number.POSITIVE_INFINITY) {
    return '+Inf';
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return '-Inf';
  }
  if (Object.is(value, -0)) {
    return '0';
  }
  return String(value);
}

function validateMetricName(name: string): void {
  if (!METRIC_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid Prometheus metric name "${name}".`);
  }
}

function validateLabelNames(
  labelNames: readonly string[],
  reservedNames: ReadonlySet<string> = new Set(),
): readonly string[] {
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const label of labelNames) {
    if (!LABEL_NAME_PATTERN.test(label) || label.startsWith('__')) {
      throw new Error(`Invalid Prometheus label name "${label}".`);
    }
    if (reservedNames.has(label)) {
      throw new Error(`Reserved Prometheus label name "${label}" cannot be used.`);
    }
    if (seen.has(label)) {
      throw new Error(`Duplicate Prometheus label name "${label}".`);
    }
    seen.add(label);
    validated.push(label);
  }
  return validated;
}

function validateAndNormalizeLabels(
  metricName: string,
  expectedNames: readonly string[],
  labels: Record<string, string> | undefined,
): { key: string; values: string[] } {
  if (expectedNames.length === 0) {
    if (labels !== undefined && Object.keys(labels).length > 0) {
      throw new Error(
        `Metric "${metricName}" does not accept labels, received: ${Object.keys(labels).join(', ')}.`,
      );
    }
    return { key: '[]', values: [] };
  }

  if (labels === undefined) {
    throw new Error(
      `Metric "${metricName}" requires labels: ${expectedNames.join(', ')}.`,
    );
  }

  const providedKeys = Object.keys(labels);
  const expectedSet = new Set(expectedNames);
  for (const key of providedKeys) {
    if (!expectedSet.has(key)) {
      throw new Error(
        `Unexpected label "${key}" for metric "${metricName}". Expected: ${expectedNames.join(', ')}.`,
      );
    }
  }

  const values: string[] = [];
  for (const name of expectedNames) {
    const value = labels[name];
    if (typeof value !== 'string') {
      throw new Error(`Missing or non-string label "${name}" for metric "${metricName}".`);
    }
    values.push(value);
  }

  return { key: JSON.stringify(values), values };
}

function formatLabelsBlock(
  labelNames: readonly string[],
  labelValues: readonly string[],
  extraLabels?: ReadonlyArray<readonly [string, string]>,
): string {
  const parts: string[] = [];
  for (let i = 0; i < labelNames.length; i += 1) {
    parts.push(`${labelNames[i]}="${escapeLabelValue(labelValues[i]!)}"`);
  }
  if (extraLabels) {
    for (const [name, value] of extraLabels) {
      parts.push(`${name}="${escapeLabelValue(value)}"`);
    }
  }
  if (parts.length === 0) {
    return '';
  }
  return `{${parts.join(',')}}`;
}

interface SeriesEntry<T> {
  values: string[];
  data: T;
}

export class Counter<L extends string = never> implements PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly type = 'counter' as const;
  readonly labelNames: readonly L[];
  private readonly series = new Map<string, SeriesEntry<number>>();

  constructor(options: MetricOptions<L>) {
    validateMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames ?? []) as readonly L[];
    if (this.labelNames.length === 0) {
      this.series.set('[]', { values: [], data: 0 });
    }
  }

  inc(value?: number): void;
  inc(labels: LabelValues<L>, value?: number): void;
  inc(labelsOrValue?: LabelValues<L> | number, maybeValue?: number): void {
    let labels: Record<string, string> | undefined;
    let delta: number;
    if (typeof labelsOrValue === 'number' || labelsOrValue === undefined) {
      labels = undefined;
      delta = labelsOrValue ?? 1;
    } else {
      labels = labelsOrValue;
      delta = maybeValue ?? 1;
    }

    if (!Number.isFinite(delta) || delta < 0) {
      throw new RangeError(
        `Counter "${this.name}" increment must be a non-negative finite number, received ${String(delta)}.`,
      );
    }

    const { key, values } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.data += delta;
    } else {
      this.series.set(key, { values, data: delta });
    }
  }

  get(labels?: LabelValues<L>): number {
    const { key } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    return this.series.get(key)?.data ?? 0;
  }

  reset(): void {
    this.series.clear();
    if (this.labelNames.length === 0) {
      this.series.set('[]', { values: [], data: 0 });
    }
  }

  render(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} counter`,
    ];
    for (const entry of this.series.values()) {
      const labelBlock = formatLabelsBlock(this.labelNames, entry.values);
      lines.push(`${this.name}${labelBlock} ${formatPrometheusNumber(entry.data)}`);
    }
    return lines.join('\n');
  }
}

export class Gauge<L extends string = never> implements PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly type = 'gauge' as const;
  readonly labelNames: readonly L[];
  private readonly series = new Map<string, SeriesEntry<number>>();

  constructor(options: MetricOptions<L>) {
    validateMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames ?? []) as readonly L[];
    if (this.labelNames.length === 0) {
      this.series.set('[]', { values: [], data: 0 });
    }
  }

  set(value: number): void;
  set(labels: LabelValues<L>, value: number): void;
  set(labelsOrValue: LabelValues<L> | number, maybeValue?: number): void {
    let labels: Record<string, string> | undefined;
    let value: number;
    if (typeof labelsOrValue === 'number') {
      labels = undefined;
      value = labelsOrValue;
    } else {
      labels = labelsOrValue;
      value = maybeValue as number;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(
        `Gauge "${this.name}" value must be a finite number, received ${String(value)}.`,
      );
    }

    const { key, values } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.data = value;
    } else {
      this.series.set(key, { values, data: value });
    }
  }

  inc(value?: number): void;
  inc(labels: LabelValues<L>, value?: number): void;
  inc(labelsOrValue?: LabelValues<L> | number, maybeValue?: number): void {
    let labels: Record<string, string> | undefined;
    let delta: number;
    if (typeof labelsOrValue === 'number' || labelsOrValue === undefined) {
      labels = undefined;
      delta = labelsOrValue ?? 1;
    } else {
      labels = labelsOrValue;
      delta = maybeValue ?? 1;
    }

    if (!Number.isFinite(delta)) {
      throw new RangeError(
        `Gauge "${this.name}" delta must be a finite number, received ${String(delta)}.`,
      );
    }

    const { key, values } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.data += delta;
    } else {
      this.series.set(key, { values, data: delta });
    }
  }

  dec(value?: number): void;
  dec(labels: LabelValues<L>, value?: number): void;
  dec(labelsOrValue?: LabelValues<L> | number, maybeValue?: number): void {
    if (typeof labelsOrValue === 'number' || labelsOrValue === undefined) {
      this.inc(-(labelsOrValue ?? 1));
    } else {
      this.inc(labelsOrValue, -(maybeValue ?? 1));
    }
  }

  get(labels?: LabelValues<L>): number {
    const { key } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    return this.series.get(key)?.data ?? 0;
  }

  reset(): void {
    this.series.clear();
    if (this.labelNames.length === 0) {
      this.series.set('[]', { values: [], data: 0 });
    }
  }

  render(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} gauge`,
    ];
    for (const entry of this.series.values()) {
      const labelBlock = formatLabelsBlock(this.labelNames, entry.values);
      lines.push(`${this.name}${labelBlock} ${formatPrometheusNumber(entry.data)}`);
    }
    return lines.join('\n');
  }
}

interface HistogramData {
  bucketCounts: number[];
  count: number;
  sum: number;
}

export class Histogram<L extends string = never> implements PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly type = 'histogram' as const;
  readonly labelNames: readonly L[];
  readonly buckets: readonly number[];
  private readonly series = new Map<string, SeriesEntry<HistogramData>>();

  constructor(options: HistogramOptions<L>) {
    validateMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames ?? [], new Set(['le'])) as readonly L[];

    const rawBuckets = options.buckets ?? DEFAULT_DURATION_BUCKETS;
    if (rawBuckets.length === 0) {
      throw new Error(`Histogram "${options.name}" must specify at least one bucket.`);
    }
    for (const b of rawBuckets) {
      if (typeof b !== 'number' || !Number.isFinite(b)) {
        throw new Error(
          `Histogram "${options.name}" bucket bounds must be finite numbers, received ${String(b)}.`,
        );
      }
    }
    const uniqueSorted = Array.from(new Set(rawBuckets)).sort((a, b) => a - b);
    this.buckets = uniqueSorted;

    if (this.labelNames.length === 0) {
      this.series.set('[]', {
        values: [],
        data: this.createEmptyData(),
      });
    }
  }

  private createEmptyData(): HistogramData {
    return {
      bucketCounts: new Array<number>(this.buckets.length).fill(0),
      count: 0,
      sum: 0,
    };
  }

  observe(value: number): void;
  observe(labels: LabelValues<L>, value: number): void;
  observe(labelsOrValue: LabelValues<L> | number, maybeValue?: number): void {
    let labels: Record<string, string> | undefined;
    let value: number;
    if (typeof labelsOrValue === 'number') {
      labels = undefined;
      value = labelsOrValue;
    } else {
      labels = labelsOrValue;
      value = maybeValue as number;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(
        `Histogram "${this.name}" observation must be a finite number, received ${String(value)}.`,
      );
    }

    const { key, values } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { values, data: this.createEmptyData() };
      this.series.set(key, entry);
    }

    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]!) {
        entry.data.bucketCounts[i] = entry.data.bucketCounts[i]! + 1;
      }
    }
    entry.data.count += 1;
    entry.data.sum += value;
  }

  get(labels?: LabelValues<L>): HistogramSnapshot | undefined {
    const { key } = validateAndNormalizeLabels(this.name, this.labelNames, labels);
    const entry = this.series.get(key);
    if (!entry) {
      return undefined;
    }
    return {
      buckets: this.buckets.map((le, index) => ({
        le,
        count: entry.data.bucketCounts[index]!,
      })),
      count: entry.data.count,
      sum: entry.data.sum,
    };
  }

  reset(): void {
    this.series.clear();
    if (this.labelNames.length === 0) {
      this.series.set('[]', {
        values: [],
        data: this.createEmptyData(),
      });
    }
  }

  render(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} histogram`,
    ];
    for (const entry of this.series.values()) {
      for (let i = 0; i < this.buckets.length; i += 1) {
        const le = formatPrometheusNumber(this.buckets[i]!);
        const bucketLabels = formatLabelsBlock(this.labelNames, entry.values, [['le', le]]);
        lines.push(`${this.name}_bucket${bucketLabels} ${formatPrometheusNumber(entry.data.bucketCounts[i]!)}`);
      }
      const infLabels = formatLabelsBlock(this.labelNames, entry.values, [['le', '+Inf']]);
      lines.push(`${this.name}_bucket${infLabels} ${formatPrometheusNumber(entry.data.count)}`);

      const baseLabels = formatLabelsBlock(this.labelNames, entry.values);
      lines.push(`${this.name}_sum${baseLabels} ${formatPrometheusNumber(entry.data.sum)}`);
      lines.push(`${this.name}_count${baseLabels} ${formatPrometheusNumber(entry.data.count)}`);
    }
    return lines.join('\n');
  }
}

export class MetricsRegistry {
  private readonly metrics: PrometheusMetric[] = [];
  private readonly metricNames = new Set<string>();
  private readonly collectProcessMetrics: boolean;
  private eventLoopMonitor?: IntervalHistogram;
  private closed = false;
  private lastCpuUserSeconds = 0;
  private lastCpuSystemSeconds = 0;

  // HTTP metrics
  readonly httpRequestsTotal: Counter<'method' | 'route' | 'status'>;
  readonly httpRequestDurationSeconds: Histogram<'method' | 'route'>;
  readonly httpRequestsInFlight: Gauge<'route'>;
  readonly httpRejectionsTotal: Counter<'reason'>;

  // MCP tool metrics
  readonly toolCallsTotal: Counter<'tool' | 'outcome'>;
  readonly toolCallDurationSeconds: Histogram<'tool'>;
  readonly toolCallsInFlight: Gauge<'tool'>;

  // Upstream DeepSeek API metrics
  readonly upstreamRequestsTotal: Counter<'method' | 'endpoint' | 'status' | 'outcome'>;
  readonly upstreamRequestDurationSeconds: Histogram<'method' | 'endpoint'>;

  // Artifact backend metrics
  readonly artifactOpsTotal: Counter<'backend' | 'op' | 'outcome'>;
  readonly artifactOpDurationSeconds: Histogram<'backend' | 'op'>;

  // Build info & process metrics
  readonly buildInfo: Gauge<'name' | 'version' | 'node_version'>;
  readonly processUptimeSeconds?: Gauge;
  readonly processResidentMemoryBytes?: Gauge;
  readonly processHeapUsedBytes?: Gauge;
  readonly processHeapTotalBytes?: Gauge;
  readonly processCpuUserSecondsTotal?: Counter;
  readonly processCpuSystemSecondsTotal?: Counter;
  readonly nodejsEventloopLagSeconds?: Gauge;

  constructor(options: MetricsRegistryOptions = {}) {
    this.collectProcessMetrics = options.collectProcessMetrics !== false;

    const serverName = options.serverName ?? SERVER_NAME;
    const serverVersion = options.serverVersion ?? SERVER_VERSION;

    // HTTP metrics
    this.httpRequestsTotal = this.register(
      new Counter({
        name: 'deepseek_mcp_http_requests_total',
        help: 'Total number of HTTP requests handled by the MCP server.',
        labelNames: ['method', 'route', 'status'] as const,
      }),
    );
    this.httpRequestDurationSeconds = this.register(
      new Histogram({
        name: 'deepseek_mcp_http_request_duration_seconds',
        help: 'HTTP request duration in seconds.',
        labelNames: ['method', 'route'] as const,
      }),
    );
    this.httpRequestsInFlight = this.register(
      new Gauge({
        name: 'deepseek_mcp_http_requests_in_flight',
        help: 'Number of HTTP requests currently in flight.',
        labelNames: ['route'] as const,
      }),
    );
    this.httpRejectionsTotal = this.register(
      new Counter({
        name: 'deepseek_mcp_http_rejections_total',
        help: 'Total number of HTTP requests rejected before MCP processing.',
        labelNames: ['reason'] as const,
      }),
    );

    // MCP tool metrics
    this.toolCallsTotal = this.register(
      new Counter({
        name: 'deepseek_mcp_tool_calls_total',
        help: 'Total number of MCP tool invocations.',
        labelNames: ['tool', 'outcome'] as const,
      }),
    );
    this.toolCallDurationSeconds = this.register(
      new Histogram({
        name: 'deepseek_mcp_tool_call_duration_seconds',
        help: 'MCP tool invocation duration in seconds.',
        labelNames: ['tool'] as const,
      }),
    );
    this.toolCallsInFlight = this.register(
      new Gauge({
        name: 'deepseek_mcp_tool_calls_in_flight',
        help: 'Number of MCP tool invocations currently in flight.',
        labelNames: ['tool'] as const,
      }),
    );

    // Upstream DeepSeek API metrics
    this.upstreamRequestsTotal = this.register(
      new Counter({
        name: 'deepseek_mcp_upstream_requests_total',
        help: 'Total number of upstream DeepSeek API requests.',
        labelNames: ['method', 'endpoint', 'status', 'outcome'] as const,
      }),
    );
    this.upstreamRequestDurationSeconds = this.register(
      new Histogram({
        name: 'deepseek_mcp_upstream_request_duration_seconds',
        help: 'Upstream DeepSeek API request duration in seconds.',
        labelNames: ['method', 'endpoint'] as const,
      }),
    );

    // Artifact backend metrics
    this.artifactOpsTotal = this.register(
      new Counter({
        name: 'deepseek_mcp_artifact_ops_total',
        help: 'Total number of artifact store operations.',
        labelNames: ['backend', 'op', 'outcome'] as const,
      }),
    );
    this.artifactOpDurationSeconds = this.register(
      new Histogram({
        name: 'deepseek_mcp_artifact_op_duration_seconds',
        help: 'Artifact store operation duration in seconds.',
        labelNames: ['backend', 'op'] as const,
      }),
    );

    // Static build & runtime info
    this.buildInfo = this.register(
      new Gauge({
        name: 'deepseek_mcp_build_info',
        help: 'Static build and runtime information for deepseek-tools-mcp.',
        labelNames: ['name', 'version', 'node_version'] as const,
      }),
    );
    this.buildInfo.set(
      {
        name: serverName,
        version: serverVersion,
        node_version: process.version,
      },
      1,
    );

    // Process & runtime metrics
    if (this.collectProcessMetrics) {
      this.processUptimeSeconds = this.register(
        new Gauge({
          name: 'deepseek_mcp_process_uptime_seconds',
          help: 'Process uptime in seconds.',
        }),
      );
      this.processResidentMemoryBytes = this.register(
        new Gauge({
          name: 'deepseek_mcp_process_resident_memory_bytes',
          help: 'Resident set size (RSS) memory usage in bytes.',
        }),
      );
      this.processHeapUsedBytes = this.register(
        new Gauge({
          name: 'deepseek_mcp_process_heap_used_bytes',
          help: 'V8 heap memory currently used in bytes.',
        }),
      );
      this.processHeapTotalBytes = this.register(
        new Gauge({
          name: 'deepseek_mcp_process_heap_total_bytes',
          help: 'V8 total allocated heap memory in bytes.',
        }),
      );
      this.processCpuUserSecondsTotal = this.register(
        new Counter({
          name: 'deepseek_mcp_process_cpu_user_seconds_total',
          help: 'Total user CPU time spent by the process in seconds.',
        }),
      );
      this.processCpuSystemSecondsTotal = this.register(
        new Counter({
          name: 'deepseek_mcp_process_cpu_system_seconds_total',
          help: 'Total system CPU time spent by the process in seconds.',
        }),
      );
      this.nodejsEventloopLagSeconds = this.register(
        new Gauge({
          name: 'deepseek_mcp_nodejs_eventloop_lag_seconds',
          help: 'Mean Node.js event loop delay in seconds.',
        }),
      );

      try {
        this.eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 });
        this.eventLoopMonitor.enable();
      } catch {
        this.eventLoopMonitor = undefined;
      }
    }
  }

  register<T extends PrometheusMetric>(metric: T): T {
    if (this.metricNames.has(metric.name)) {
      throw new Error(`Duplicate metric name "${metric.name}" in MetricsRegistry.`);
    }
    this.metricNames.add(metric.name);
    this.metrics.push(metric);
    return metric;
  }

  incHttpInFlight(route: HttpRouteLabel): void {
    this.httpRequestsInFlight.inc({ route }, 1);
  }

  decHttpInFlight(route: HttpRouteLabel): void {
    const current = this.httpRequestsInFlight.get({ route });
    this.httpRequestsInFlight.set({ route }, Math.max(0, current - 1));
  }

  observeHttpRequest(input: ObserveHttpRequestInput): void {
    const method = input.method.toUpperCase();
    const status = String(input.status);
    this.httpRequestsTotal.inc({ method, route: input.route, status }, 1);
    if (Number.isFinite(input.durationSeconds)) {
      this.httpRequestDurationSeconds.observe(
        { method, route: input.route },
        Math.max(0, input.durationSeconds),
      );
    }
  }

  incHttpRejection(reason: HttpRejectionReason): void {
    this.httpRejectionsTotal.inc({ reason }, 1);
  }

  incToolInFlight(tool: string): void {
    this.toolCallsInFlight.inc({ tool }, 1);
  }

  decToolInFlight(tool: string): void {
    const current = this.toolCallsInFlight.get({ tool });
    this.toolCallsInFlight.set({ tool }, Math.max(0, current - 1));
  }

  observeToolCall(input: ObserveToolCallInput): void {
    this.toolCallsTotal.inc({ tool: input.tool, outcome: input.outcome }, 1);
    if (Number.isFinite(input.durationSeconds)) {
      this.toolCallDurationSeconds.observe(
        { tool: input.tool },
        Math.max(0, input.durationSeconds),
      );
    }
  }

  observeUpstreamRequest(input: ObserveUpstreamRequestInput): void {
    const method = input.method.toUpperCase();
    const status = input.status === undefined ? 'none' : String(input.status);
    this.upstreamRequestsTotal.inc(
      {
        method,
        endpoint: input.endpoint,
        status,
        outcome: input.outcome,
      },
      1,
    );
    if (Number.isFinite(input.durationSeconds)) {
      this.upstreamRequestDurationSeconds.observe(
        { method, endpoint: input.endpoint },
        Math.max(0, input.durationSeconds),
      );
    }
  }

  observeArtifactOp(input: ObserveArtifactOpInput): void {
    this.artifactOpsTotal.inc(
      { backend: input.backend, op: input.op, outcome: input.outcome },
      1,
    );
    if (Number.isFinite(input.durationSeconds)) {
      this.artifactOpDurationSeconds.observe(
        { backend: input.backend, op: input.op },
        Math.max(0, input.durationSeconds),
      );
    }
  }

  private collectProcessSnapshots(): void {
    if (!this.collectProcessMetrics) {
      return;
    }

    const uptime = process.uptime();
    if (Number.isFinite(uptime) && uptime >= 0) {
      this.processUptimeSeconds?.set(uptime);
    }

    const memory = process.memoryUsage();
    this.processResidentMemoryBytes?.set(memory.rss);
    this.processHeapUsedBytes?.set(memory.heapUsed);
    this.processHeapTotalBytes?.set(memory.heapTotal);

    const cpu = process.cpuUsage();
    const userSeconds = cpu.user / 1e6;
    const systemSeconds = cpu.system / 1e6;
    if (Number.isFinite(userSeconds) && userSeconds > this.lastCpuUserSeconds) {
      this.processCpuUserSecondsTotal?.inc(userSeconds - this.lastCpuUserSeconds);
      this.lastCpuUserSeconds = userSeconds;
    }
    if (Number.isFinite(systemSeconds) && systemSeconds > this.lastCpuSystemSeconds) {
      this.processCpuSystemSecondsTotal?.inc(systemSeconds - this.lastCpuSystemSeconds);
      this.lastCpuSystemSeconds = systemSeconds;
    }

    if (this.eventLoopMonitor && !this.closed) {
      const meanNs = this.eventLoopMonitor.mean;
      const lagSeconds = Number.isFinite(meanNs) && meanNs >= 0 ? meanNs / 1e9 : 0;
      this.nodejsEventloopLagSeconds?.set(lagSeconds);
    } else {
      this.nodejsEventloopLagSeconds?.set(0);
    }
  }

  render(): string {
    this.collectProcessSnapshots();
    return `${this.metrics.map((metric) => metric.render()).join('\n\n')}\n`;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.eventLoopMonitor) {
      this.eventLoopMonitor.disable();
      this.eventLoopMonitor = undefined;
    }
  }
}

export function createMetricsRegistry(options: MetricsRegistryOptions = {}): MetricsRegistry {
  return new MetricsRegistry(options);
}
