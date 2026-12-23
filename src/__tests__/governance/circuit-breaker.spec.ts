import CircuitBreakerLib from 'opossum';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CircuitBreakerDecorator,
  shutdownCircuitBreakers,
} from '@/governance/circuit-breaker/circuit-breaker.decorator';

const instances = new Set<object>();

function track<T extends object>(instance: T): T {
  instances.add(instance);
  return instance;
}

afterEach(() => {
  for (const instance of instances) shutdownCircuitBreakers(instance);
  instances.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('CircuitBreakerDecorator', () => {
  it('持续熔断，半开失败后继续熔断，半开成功后恢复', async () => {
    vi.useFakeTimers();
    const resetTimeout = 100;

    class Service {
      readonly action = vi.fn(async (healthy: boolean) => {
        if (!healthy) throw new Error('服务故障');
        return '正常';
      });

      @CircuitBreakerDecorator<Service, [boolean], string>(
        { volumeThreshold: 1, resetTimeout },
        () => '降级',
      )
      request(healthy: boolean) {
        return this.action(healthy);
      }
    }

    const service = track(new Service());
    expect(await service.request(false)).toBe('降级');
    expect(await service.request(true)).toBe('降级');
    expect(service.action).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(resetTimeout);
    expect(await service.request(false)).toBe('降级');
    expect(await service.request(true)).toBe('降级');
    expect(service.action).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(resetTimeout);
    expect(await service.request(true)).toBe('正常');
    expect(await service.request(true)).toBe('正常');
    expect(service.action.mock.calls).toEqual([[false], [false], [true], [true]]);
  });

  it('并发调用和降级各自使用本次参数及对象上下文', async () => {
    const fallback = vi.fn(function (this: Service, ...args: [string, boolean]) {
      return `${this.name}:${args.join(':')}`;
    });

    class Service {
      readonly name = '订单';

      @CircuitBreakerDecorator<Service, [string, boolean], string>(
        { volumeThreshold: 10 },
        fallback,
      )
      async request(value: string, fail: boolean) {
        await Promise.resolve();
        if (fail) throw new Error(value);
        return `${this.name}:${value}`;
      }
    }

    const service = track(new Service());
    expect(await Promise.all([service.request('A', false), service.request('B', true)])).toEqual([
      '订单:A',
      '订单:B:true',
    ]);
    expect(fallback.mock.calls).toEqual([['B', true]]);
  });

  it('不同对象和同一个对象的不同方法独立熔断', async () => {
    const options = { volumeThreshold: 1 };

    class Service {
      @CircuitBreakerDecorator<Service, [boolean], string>(options, () => '降级')
      async request(healthy: boolean) {
        if (!healthy) throw new Error('服务故障');
        return '正常';
      }

      @CircuitBreakerDecorator<Service, [], string>(options, () => '降级')
      async status() {
        return '健康';
      }
    }

    const first = track(new Service());
    const second = track(new Service());
    expect(await first.request(false)).toBe('降级');
    expect(await first.request(true)).toBe('降级');
    expect(await first.status()).toBe('健康');
    expect(await second.request(true)).toBe('正常');
  });

  it('不同对象各自拥有 Opossum 创建的缓存', async () => {
    const options = { cache: true };

    class Service {
      readonly action = vi.fn(async (key: string) => `${this.name}:${key}`);

      constructor(private readonly name: string) {}

      @CircuitBreakerDecorator<Service, [string], string>(options)
      request(key: string) {
        return this.action(key);
      }
    }

    const first = track(new Service('A'));
    const second = track(new Service('B'));
    expect(await first.request('item')).toBe('A:item');
    expect(await second.request('item')).toBe('B:item');
    expect(await first.request('item')).toBe('A:item');
    expect(first.action).toHaveBeenCalledTimes(1);
    expect(options).toEqual({ cache: true });
  });

  it('等待原有销毁钩子完成，并且每个熔断器只释放一次', async () => {
    const shutdown = vi.spyOn(CircuitBreakerLib.prototype, 'shutdown');
    let finishDestroy!: () => void;
    const canFinish = new Promise<void>((resolve) => {
      finishDestroy = resolve;
    });

    class Service {
      readonly events: string[] = [];

      @CircuitBreakerDecorator<Service, [], string>()
      async request() {
        return '正常';
      }

      async onModuleDestroy() {
        this.events.push('开始');
        await canFinish;
        this.events.push('完成');
      }
    }

    const service = track(new Service());
    await service.request();
    await service.request();
    const destroying = service.onModuleDestroy();
    try {
      expect(service.events).toEqual(['开始']);
      expect(shutdown).not.toHaveBeenCalled();
    } finally {
      finishDestroy();
      await destroying;
    }
    expect(service.events).toEqual(['开始', '完成']);
    expect(shutdown).toHaveBeenCalledTimes(1);
    shutdownCircuitBreakers(service);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('不可扩展的普通对象可以正常调用并手动释放', async () => {
    const shutdown = vi.spyOn(CircuitBreakerLib.prototype, 'shutdown');

    class Service {
      @CircuitBreakerDecorator<Service, [], string>()
      async request() {
        return '正常';
      }
    }

    const service = track(Object.freeze(new Service()));
    expect(await service.request()).toBe('正常');
    expect(await service.request()).toBe('正常');
    shutdownCircuitBreakers(service);
    shutdownCircuitBreakers(service);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});
