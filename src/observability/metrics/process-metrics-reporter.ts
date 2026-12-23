import {
  PROCESS_METRICS_LIMITS as limits,
  ProcessMetricsSampler,
  type ProcessMetricsAddress,
  type ProcessMetricsSnapshot,
} from './process-metrics';

/** 每条认证连接至多一组采样任务，监听接口请求的开关不参与其生命周期。 */
export class ProcessMetricsReporter {
  private sampler?: ProcessMetricsSampler;
  private cpuTimer?: NodeJS.Timeout;
  private reportTimer?: NodeJS.Timeout;

  constructor(readonly address: ProcessMetricsAddress) {}

  start(intervalMs: number, publish: (sample: ProcessMetricsSnapshot) => void) {
    this.stop();
    if (
      !Number.isInteger(intervalMs) ||
      intervalMs < limits.minIntervalMs ||
      intervalMs > limits.maxIntervalMs
    )
      return;
    const sampler = new ProcessMetricsSampler();
    this.sampler = sampler;
    this.cpuTimer = setInterval(() => sampler.sampleCpu(), limits.cpuSampleMs).unref();
    const report = async () => {
      try {
        await sampler.sampleDisk();
        // 断线期间未完成的异步采样不能进入下一条连接。
        if (this.sampler === sampler) publish(sampler.snapshot());
      } catch {
        // 资源采样或传输异常只跳过一帧，不中断调用图和业务请求。
      }
    };
    this.reportTimer = setInterval(() => void report(), intervalMs).unref();
    void report();
  }

  stop() {
    clearInterval(this.cpuTimer);
    clearInterval(this.reportTimer);
    this.sampler = undefined;
    this.cpuTimer = this.reportTimer = undefined;
  }
}
