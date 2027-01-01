import { afterEach, describe, expect, it } from 'vitest';
import {
  Counter,
  DEFAULT_DURATION_BUCKETS,
  Gauge,
  Histogram,
  MetricsRegistry,
  PROMETHEUS_CONTENT_TYPE,
  createMetricsRegistry,
  escapeLabelValue,
  normalizeHttpRoute,
} from '../src/metrics.js';
import { SERVER_NAME, SERVER_VERSION } from '../src/server.js';

const openRegistries: MetricsRegistry[] = [];

function trackRegistry(registry: MetricsRegistry): MetricsRegistry {
  openRegistries.push(registry);
  return registry;
}

afterEach(() => {
  while (openRegistries.length > 0) {
    openRegistries.pop()?.close();
  }
});

/**
 * Validate that a rendered Prometheus v0.0.4 text exposition document conforms
 * to the line grammar (# HELP, # TYPE, empty lines, and metric sample lines).
 */
function assertValidPrometheusText(text: string): void {
  expect(text.endsWith('\n')).toBe(true);
  const lines = text.split('\n');
  const helpLinePattern = /^# HELP [a-zA-Z_:][a-zA-Z0-9_:]* .+$/;
  const typeLinePattern = /^# TYPE [a-zA-Z_:][a-zA-Z0-9_:]* (counter|gauge|histogram|summary|untyped)$/;
  const sampleLinePattern =
    /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*"(,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*")*\})? (?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\+Inf|-Inf|NaN)$/;

  for (const line of lines) {
    if (line === '') {
      continue;
    }
    if (line.startsWith('# HELP ')) {
      expect(line).toMatch(helpLinePattern);
    } else if (line.startsWith('# TYPE ')) {
      expect(line).toMatch(typeLinePattern);
    } else {
      expect(line).toMatch(sampleLinePattern);
    }
  }
}

describe('Prometheus primitives', () => {
  it('exports the canonical Prometheus v0.0.4 content type', () => {
    expect(PROMETHEUS_CONTENT_TYPE).toBe('text/plain; version=0.0.4; charset=utf-8');
  });

  it('escapes backslashes, double quotes, and newlines in label values', () => {
    expect(escapeLabelValue('plain')).toBe('plain');
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
    expect(escapeLabelValue('\\\n"')).toBe('\\\\\\n\\"');
  });

  it('normalizes HTTP routes without cardinality explosion', () => {
    expect(
      normalizeHttpRoute('/mcp', { mcpPath: '/mcp', metricsEnabled: true, metricsPath: '/metrics' }),
    ).toBe('mcp');
    expect(
      normalizeHttpRoute('/health', { mcpPath: '/mcp', metricsEnabled: true, metricsPath: '/metrics' }),
    ).toBe('health');
    expect(
      normalizeHttpRoute('/ready', { mcpPath: '/mcp', metricsEnabled: true, metricsPath: '/metrics' }),
    ).toBe('ready');
    expect(
      normalizeHttpRoute('/metrics', { mcpPath: '/mcp', metricsEnabled: true, metricsPath: '/metrics' }),
    ).toBe('metrics');
    expect(
      normalizeHttpRoute('/metrics', { mcpPath: '/mcp', metricsEnabled: false, metricsPath: '/metrics' }),
    ).toBe('unmatched');
    expect(
      normalizeHttpRoute('/custom-metrics', {
        mcpPath: '/api/mcp',
        metricsEnabled: true,
        metricsPath: '/custom-metrics',
      }),
    ).toBe('metrics');
    expect(
      normalizeHttpRoute('/health', { mcpPath: '/health', metricsEnabled: true, metricsPath: '/metrics' }),
    ).toBe('mcp');
    expect(
      normalizeHttpRoute('/arbitrary/user/12345', {
        mcpPath: '/mcp',
        metricsEnabled: true,
        metricsPath: '/metrics',
      }),
    ).toBe('unmatched');
    expect(
      normalizeHttpRoute('/mcp/artifacts', {
        mcpPath: '/mcp',
        artifactsEnabled: true,
        metricsEnabled: true,
        metricsPath: '/metrics',
      }),
    ).toBe('artifacts');
    expect(
      normalizeHttpRoute('/mcp/artifacts/art_123456', {
        mcpPath: '/mcp',
        artifactsEnabled: true,
        metricsEnabled: true,
        metricsPath: '/metrics',
      }),
    ).toBe('artifacts');
    expect(
      normalizeHttpRoute('/mcp/artifacts/art_123456', {
        mcpPath: '/mcp',
        artifactsEnabled: false,
        metricsEnabled: true,
        metricsPath: '/metrics',
      }),
    ).toBe('unmatched');
  });

  it('implements Counter with validation, increment, reset, and rendering', () => {
    const unlabeled = new Counter({ name: 'test_events_total', help: 'Total test events.' });
    expect(unlabeled.get()).toBe(0);
    unlabeled.inc();
    unlabeled.inc(4);
    expect(unlabeled.get()).toBe(5);
    expect(unlabeled.render()).toBe(
      '# HELP test_events_total Total test events.\n# TYPE test_events_total counter\ntest_events_total 5',
    );
    unlabeled.reset();
    expect(unlabeled.get()).toBe(0);

    const labeled = new Counter({
      name: 'test_labeled_total',
      help: 'Help with \\ slash\nand newline',
      labelNames: ['method', 'path'] as const,
    });
    labeled.inc({ method: 'GET', path: '/a"b\\c\nd' });
    labeled.inc({ method: 'GET', path: '/a"b\\c\nd' }, 2);
    expect(labeled.get({ method: 'GET', path: '/a"b\\c\nd' })).toBe(3);

    const rendered = labeled.render();
    expect(rendered).toContain('# HELP test_labeled_total Help with \\\\ slash\\nand newline');
    expect(rendered).toContain('# TYPE test_labeled_total counter');
    expect(rendered).toContain('test_labeled_total{method="GET",path="/a\\"b\\\\c\\nd"} 3');
    assertValidPrometheusText(`${rendered}\n`);

    // Validation errors
    expect(() => unlabeled.inc(-1)).toThrow(RangeError);
    expect(() => unlabeled.inc(Number.NaN)).toThrow(RangeError);
    expect(() => unlabeled.inc(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => new Counter({ name: '123bad', help: 'bad' })).toThrow(/Invalid Prometheus metric name/);
    expect(() => new Counter({ name: 'ok_name', help: 'bad', labelNames: ['__reserved'] })).toThrow(
      /Invalid Prometheus label name/,
    );
    expect(() => new Counter({ name: 'ok_name', help: 'dup', labelNames: ['a', 'a'] })).toThrow(
      /Duplicate Prometheus label name/,
    );
    expect(() => labeled.inc({ method: 'GET' } as unknown as { method: string; path: string })).toThrow(
      /Missing or non-string label/,
    );
    expect(() =>
      labeled.inc({ method: 'GET', path: '/x', extra: 'y' } as unknown as { method: string; path: string }),
    ).toThrow(/Unexpected label/);
    expect(() => (unlabeled as unknown as Counter<'a'>).inc({ a: '1' })).toThrow(/does not accept labels/);
  });

  it('implements Gauge with set, inc, dec, reset, and rendering', () => {
    const unlabeled = new Gauge({ name: 'test_temp', help: 'Temperature.' });
    expect(unlabeled.get()).toBe(0);
    unlabeled.set(12.5);
    unlabeled.inc(2.5);
    unlabeled.dec(5);
    expect(unlabeled.get()).toBe(10);
    unlabeled.dec();
    expect(unlabeled.get()).toBe(9);
    unlabeled.set(-0);
    expect(unlabeled.render()).toContain('test_temp 0');

    const labeled = new Gauge({
      name: 'test_in_flight',
      help: 'In flight.',
      labelNames: ['route'] as const,
    });
    labeled.inc({ route: 'mcp' });
    labeled.inc({ route: 'mcp' }, 2);
    labeled.dec({ route: 'mcp' });
    expect(labeled.get({ route: 'mcp' })).toBe(2);
    labeled.set({ route: 'health' }, 4);
    expect(labeled.render()).toContain('test_in_flight{route="mcp"} 2');
    expect(labeled.render()).toContain('test_in_flight{route="health"} 4');
    assertValidPrometheusText(`${labeled.render()}\n`);

    expect(() => unlabeled.set(Number.NaN)).toThrow(RangeError);
    expect(() => unlabeled.inc(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    labeled.reset();
    expect(labeled.get({ route: 'mcp' })).toBe(0);
  });

  it('implements Histogram with cumulative buckets, +Inf, _sum, _count, and label validation', () => {
    const hist = new Histogram({
      name: 'test_latency_seconds',
      help: 'Request latency.',
      labelNames: ['route'] as const,
      buckets: [0.5, 0.1, 1.0, 0.5], // intentionally unsorted with duplicate
    });

    expect(hist.buckets).toEqual([0.1, 0.5, 1]);
    expect(hist.get({ route: 'mcp' })).toBeUndefined();

    hist.observe({ route: 'mcp' }, 0.05);
    hist.observe({ route: 'mcp' }, 0.1);
    hist.observe({ route: 'mcp' }, 0.4);
    hist.observe({ route: 'mcp' }, 2.5);

    const snapshot = hist.get({ route: 'mcp' });
    expect(snapshot).toEqual({
      buckets: [
        { le: 0.1, count: 2 },
        { le: 0.5, count: 3 },
        { le: 1, count: 3 },
      ],
      count: 4,
      sum: 3.05,
    });

    const rendered = hist.render();
    expect(rendered).toBe(
      [
        '# HELP test_latency_seconds Request latency.',
        '# TYPE test_latency_seconds histogram',
        'test_latency_seconds_bucket{route="mcp",le="0.1"} 2',
        'test_latency_seconds_bucket{route="mcp",le="0.5"} 3',
        'test_latency_seconds_bucket{route="mcp",le="1"} 3',
        'test_latency_seconds_bucket{route="mcp",le="+Inf"} 4',
        'test_latency_seconds_sum{route="mcp"} 3.05',
        'test_latency_seconds_count{route="mcp"} 4',
      ].join('\n'),
    );
    assertValidPrometheusText(`${rendered}\n`);

    // Unlabeled histogram renders `{le="..."}` on buckets and no braces on _sum/_count
    const unlabeledHist = new Histogram({
      name: 'test_unlabeled_seconds',
      help: 'Unlabeled histogram.',
      buckets: [1, 5],
    });
    unlabeledHist.observe(0.5);
    expect(unlabeledHist.render()).toBe(
      [
        '# HELP test_unlabeled_seconds Unlabeled histogram.',
        '# TYPE test_unlabeled_seconds histogram',
        'test_unlabeled_seconds_bucket{le="1"} 1',
        'test_unlabeled_seconds_bucket{le="5"} 1',
        'test_unlabeled_seconds_bucket{le="+Inf"} 1',
        'test_unlabeled_seconds_sum 0.5',
        'test_unlabeled_seconds_count 1',
      ].join('\n'),
    );
    assertValidPrometheusText(`${unlabeledHist.render()}\n`);

    // Validation errors
    expect(() => new Histogram({ name: 'bad_le', help: 'h', labelNames: ['le'] })).toThrow(
      /Reserved Prometheus label name "le"/,
    );
    expect(() => new Histogram({ name: 'bad_empty', help: 'h', buckets: [] })).toThrow(
      /at least one bucket/,
    );
    expect(() => new Histogram({ name: 'bad_inf', help: 'h', buckets: [1, Number.POSITIVE_INFINITY] })).toThrow(
      /finite numbers/,
    );
    expect(() => unlabeledHist.observe(Number.NaN)).toThrow(RangeError);
  });
});

describe('MetricsRegistry', () => {
  it('records HTTP, MCP tool, and upstream domain helpers and renders valid Prometheus v0.0.4', () => {
    const registry = trackRegistry(
      createMetricsRegistry({
        collectProcessMetrics: false,
        serverName: 'custom-mcp',
        serverVersion: '9.9.9',
      }),
    );

    // HTTP metrics
    registry.incHttpInFlight('mcp');
    registry.incHttpInFlight('mcp');
    expect(registry.httpRequestsInFlight.get({ route: 'mcp' })).toBe(2);
    registry.decHttpInFlight('mcp');
    registry.decHttpInFlight('mcp');
    registry.decHttpInFlight('mcp'); // clamps cleanly at 0
    expect(registry.httpRequestsInFlight.get({ route: 'mcp' })).toBe(0);

    registry.observeHttpRequest({ method: 'post', route: 'mcp', status: 200, durationSeconds: 0.042 });
    registry.observeHttpRequest({ method: 'GET', route: 'health', status: 200, durationSeconds: 0.002 });
    registry.incHttpRejection('host');
    registry.incHttpRejection('origin');
    registry.incHttpRejection('auth');
    registry.incHttpRejection('metrics_auth');
    registry.incHttpRejection('bad_request');
    registry.incHttpRejection('body_timeout');
    registry.incHttpRejection('not_found');
    registry.incHttpRejection('method_not_allowed');

    // MCP tool metrics
    registry.incToolInFlight('deepseek_search');
    expect(registry.toolCallsInFlight.get({ tool: 'deepseek_search' })).toBe(1);
    registry.decToolInFlight('deepseek_search');
    registry.decToolInFlight('deepseek_search'); // clamps cleanly at 0
    expect(registry.toolCallsInFlight.get({ tool: 'deepseek_search' })).toBe(0);

    registry.observeToolCall({ tool: 'deepseek_search', outcome: 'ok', durationSeconds: 0.35 });
    registry.observeToolCall({ tool: 'deepseek_search', outcome: 'error', durationSeconds: 0.12 });

    // Upstream DeepSeek API metrics
    registry.observeUpstreamRequest({
      method: 'post',
      endpoint: '/chat/completions',
      status: 200,
      outcome: 'ok',
      durationSeconds: 1.25,
    });
    registry.observeUpstreamRequest({
      method: 'get',
      endpoint: '/files/:file_id',
      status: undefined,
      outcome: 'timeout',
      durationSeconds: 60.0,
    });

    const text = registry.render();
    assertValidPrometheusText(text);

    // Build info uses provided metadata
    expect(text).toContain(
      `deepseek_mcp_build_info{name="custom-mcp",version="9.9.9",node_version="${process.version}"} 1`,
    );

    // Process metrics omitted when collectProcessMetrics is false
    expect(text).not.toContain('deepseek_mcp_process_uptime_seconds');
    expect(text).not.toContain('deepseek_mcp_nodejs_eventloop_lag_seconds');

    // HTTP assertions
    expect(text).toContain('deepseek_mcp_http_requests_total{method="POST",route="mcp",status="200"} 1');
    expect(text).toContain('deepseek_mcp_http_requests_total{method="GET",route="health",status="200"} 1');
    expect(text).toContain(
      `deepseek_mcp_http_request_duration_seconds_bucket{method="POST",route="mcp",le="${DEFAULT_DURATION_BUCKETS[3]}"} 1`,
    );
    expect(text).toContain('deepseek_mcp_http_request_duration_seconds_bucket{method="POST",route="mcp",le="+Inf"} 1');
    expect(text).toContain('deepseek_mcp_http_request_duration_seconds_sum{method="POST",route="mcp"} 0.042');
    expect(text).toContain('deepseek_mcp_http_request_duration_seconds_count{method="POST",route="mcp"} 1');
    expect(text).toContain('deepseek_mcp_http_requests_in_flight{route="mcp"} 0');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="host"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="origin"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="auth"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="metrics_auth"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="bad_request"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="body_timeout"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="not_found"} 1');
    expect(text).toContain('deepseek_mcp_http_rejections_total{reason="method_not_allowed"} 1');

    // Tool assertions
    expect(text).toContain('deepseek_mcp_tool_calls_total{tool="deepseek_search",outcome="ok"} 1');
    expect(text).toContain('deepseek_mcp_tool_calls_total{tool="deepseek_search",outcome="error"} 1');
    expect(text).toContain('deepseek_mcp_tool_call_duration_seconds_count{tool="deepseek_search"} 2');
    expect(text).toContain('deepseek_mcp_tool_calls_in_flight{tool="deepseek_search"} 0');

    // Upstream assertions
    expect(text).toContain(
      'deepseek_mcp_upstream_requests_total{method="POST",endpoint="/chat/completions",status="200",outcome="ok"} 1',
    );
    expect(text).toContain(
      'deepseek_mcp_upstream_requests_total{method="GET",endpoint="/files/:file_id",status="none",outcome="timeout"} 1',
    );
    expect(text).toContain(
      'deepseek_mcp_upstream_request_duration_seconds_sum{method="POST",endpoint="/chat/completions"} 1.25',
    );
    expect(text).toContain(
      'deepseek_mcp_upstream_request_duration_seconds_count{method="GET",endpoint="/files/:file_id"} 1',
    );
  });

  it('collects Node.js process and event-loop metrics by default and cleans up on close()', async () => {
    const registry = trackRegistry(createMetricsRegistry());

    // Allow the 20ms event-loop monitor to record at least one sample
    await new Promise((resolve) => setTimeout(resolve, 35));

    const firstRender = registry.render();
    assertValidPrometheusText(firstRender);

    expect(firstRender).toContain(
      `deepseek_mcp_build_info{name="${SERVER_NAME}",version="${SERVER_VERSION}",node_version="${process.version}"} 1`,
    );
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_uptime_seconds gauge');
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_resident_memory_bytes gauge');
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_heap_used_bytes gauge');
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_heap_total_bytes gauge');
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_cpu_user_seconds_total counter');
    expect(firstRender).toContain('# TYPE deepseek_mcp_process_cpu_system_seconds_total counter');
    expect(firstRender).toContain('# TYPE deepseek_mcp_nodejs_eventloop_lag_seconds gauge');

    expect(registry.processUptimeSeconds!.get()).toBeGreaterThanOrEqual(0);
    expect(registry.processResidentMemoryBytes!.get()).toBeGreaterThan(0);
    expect(registry.processHeapUsedBytes!.get()).toBeGreaterThan(0);
    expect(registry.processHeapTotalBytes!.get()).toBeGreaterThan(0);
    expect(registry.processCpuUserSecondsTotal!.get()).toBeGreaterThanOrEqual(0);
    expect(registry.processCpuSystemSecondsTotal!.get()).toBeGreaterThanOrEqual(0);
    expect(registry.nodejsEventloopLagSeconds!.get()).toBeGreaterThanOrEqual(0);

    // Calling render() a second time stays valid and CPU counters remain monotonic
    const prevUserCpu = registry.processCpuUserSecondsTotal!.get();
    const prevSystemCpu = registry.processCpuSystemSecondsTotal!.get();
    const secondRender = registry.render();
    assertValidPrometheusText(secondRender);
    expect(registry.processCpuUserSecondsTotal!.get()).toBeGreaterThanOrEqual(prevUserCpu);
    expect(registry.processCpuSystemSecondsTotal!.get()).toBeGreaterThanOrEqual(prevSystemCpu);

    // close() is idempotent and render() after close() remains safe
    registry.close();
    registry.close();
    const afterCloseRender = registry.render();
    assertValidPrometheusText(afterCloseRender);
    expect(registry.nodejsEventloopLagSeconds!.get()).toBe(0);
  });

  it('rejects duplicate metric names in the registry', () => {
    const registry = trackRegistry(createMetricsRegistry({ collectProcessMetrics: false }));
    expect(() =>
      registry.register(new Counter({ name: 'deepseek_mcp_http_requests_total', help: 'dup' })),
    ).toThrow(/Duplicate metric name/);
  });
});
