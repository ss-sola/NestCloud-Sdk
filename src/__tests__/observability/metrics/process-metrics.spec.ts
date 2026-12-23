import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpus, totalmem } from 'node:os';
import { ProcessMetricsReporter } from '@/observability/metrics/process-metrics-reporter';
import { ProcessMetricsSampler } from '@/observability/metrics/process-metrics';

describe('进程指标', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('连接后立即上报，按周期更新，重连不重复采样，关闭后不再发送', async () => {
    vi.useFakeTimers();
    vi.spyOn(ProcessMetricsSampler.prototype, 'sampleDisk').mockResolvedValue(undefined);
    const reporter = new ProcessMetricsReporter({ host: 'worker', port: 3200 });
    const first = vi.fn(),
      second = vi.fn();
    reporter.start(5000, first);
    await vi.advanceTimersByTimeAsync(0);
    expect(first).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rssBytes: expect.any(Number), cpuPercent: null }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(first).toHaveBeenCalledTimes(2);
    reporter.start(10000, second);
    await vi.advanceTimersByTimeAsync(10000);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    reporter.stop();
    await vi.advanceTimersByTimeAsync(20000);
    expect(second).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('断开后丢弃仍在等待磁盘采样的结果，拒绝异常上报周期', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const disk = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(ProcessMetricsSampler.prototype, 'sampleDisk').mockReturnValue(disk);
    const reporter = new ProcessMetricsReporter({ host: 'node', port: 3001 });
    const emit = vi.fn();
    for (const ms of [0, 4999, 5000.5, 300001]) reporter.start(ms, emit);
    expect(vi.getTimerCount()).toBe(0);
    reporter.start(5000, emit);
    reporter.stop();
    release();
    await disk;
    expect(emit).not.toHaveBeenCalled();
  });

  it('首份快照保留内存并区分 CPU 尚未采样', () => {
    const sampler = new ProcessMetricsSampler();
    expect(sampler.snapshot()).toMatchObject({
      cpuPercent: null,
      cpuWindowMs: null,
      cpuLogicalCoreCount: cpus().length || undefined,
      systemTotalMemoryBytes: totalmem(),
      systemUsedMemoryBytes: expect.any(Number),
      rssBytes: expect.any(Number),
      heapUsedBytes: expect.any(Number),
      heapTotalBytes: expect.any(Number),
    });
    sampler.sampleCpu();
    expect(sampler.snapshot().cpuPercent).toBeGreaterThanOrEqual(0);
  });

  it('采集工作目录文件系统的磁盘容量与已用空间', async () => {
    const sampler = new ProcessMetricsSampler();
    await sampler.sampleDisk();
    const { diskTotalBytes, diskUsedBytes } = sampler.snapshot();
    expect(diskTotalBytes).toBeGreaterThan(0);
    expect(diskUsedBytes).toBeGreaterThanOrEqual(0);
    expect(diskUsedBytes).toBeLessThanOrEqual(diskTotalBytes!);
  });
});
