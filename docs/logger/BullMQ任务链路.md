# BullMQ 任务链路

使用 `createBullMQTelemetry()` 为 BullMQ 6 的 `Queue` 和 `Worker` 提供原生 `telemetry` 适配。SDK 通过结构化接口接入，应用仍负责安装 BullMQ、连接 Redis 和运行处理器。适配同时接续 SDK 请求作用域、OpenTelemetry span 和现有的 `AppLogger` 日志。

```ts
import { ContextService, createBullMQTelemetry } from '@nest-cloud/sdk';
import { Queue, Worker } from 'bullmq';

const telemetry = createBullMQTelemetry();
const queue = new Queue<{ _headers?: Record<string, string> }>('files', { connection, telemetry });
const worker = new Worker<{ _headers?: Record<string, string> }>(
  queue.name,
  (job) =>
    ContextService.withQueueJob(
      job.data._headers,
      () => handle(job),
      Boolean(job.opts.telemetry?.metadata),
    ),
  { connection, telemetry },
);
```

`Queue.add()` 将生产者的 W3C `traceparent` 和可选 `tracestate` 写入 BullMQ 原生遥测元数据。每次 Worker 处理尝试从该元数据取得父上下文并创建独立 span。`withQueueJob()` 保留应用既有的请求头。任务缺少有效原生元数据但带有效的旧传播头时，SDK 通过 `_headers` 恢复原有链路并跳过独立的原生处理日志。定时任务等没有上游链路的任务保留原生消费者 span 作为独立根节点。任务作用域内也可使用 [`@TraceMethod()`](./业务方法链路.md)。

`BullMQTrace` 在原生加入队列和处理尝试结束时向 `*-trace.log` 写入一条 INFO 记录。记录包含阶段、队列名称、任务名称和 ID、时间、耗时、结果、可用时的父 span 和 `attemptsMade`。入队失败且尚未分配 ID 时，ID 为空字符串。暂停、批量操作等其他原生 spans 不生成流程节点。失败标记为 `outcome: 'failed'`。任务结果、任务数据、完整异常和 BullMQ 事件载荷不会写入这条日志。
