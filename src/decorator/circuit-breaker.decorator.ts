import { ProjectException } from '@/exception/global.exception';
import CircuitBreakerLib from 'opossum';

type AsyncOrSync<T> = T | Promise<T>;
type CircuitBreakerOptions = Record<string, unknown>;
type CircuitBreakerMethod<This, Args extends unknown[], Result> = (
  this: This,
  ...args: Args
) => AsyncOrSync<Result>;

interface CircuitBreakerInstance<Args extends unknown[], Result> {
  fallback(handler: (...args: [...Args, unknown]) => AsyncOrSync<Result>): void;
  fire(...args: Args): Promise<Result>;
  shutdown(): void;
}

interface CircuitBreakerConstructor {
  new <Args extends unknown[], Result>(
    action: (...args: Args) => AsyncOrSync<Result>,
    options?: CircuitBreakerOptions,
  ): CircuitBreakerInstance<Args, Result>;
}

const CircuitBreaker = CircuitBreakerLib as unknown as CircuitBreakerConstructor;
const breakersByInstance = new WeakMap<object, Map<symbol, { shutdown(): void }>>();

/** 释放同一对象上已创建的熔断器。普通对象和静态方法可在使用结束时显式调用。 */
export function shutdownCircuitBreakers(instance: object): void {
  const breakers = breakersByInstance.get(instance);
  if (!breakers) return;
  for (const breaker of breakers.values()) breaker.shutdown();
  breakers.clear();
}

function installShutdownHook(instance: object): void {
  if (typeof instance === 'function') return;
  const existing = Object.getOwnPropertyDescriptor(instance, 'onModuleDestroy');
  if (
    !Object.isExtensible(instance) ||
    (existing && (!existing.configurable || !('value' in existing)))
  )
    return;

  const destroy = (instance as { onModuleDestroy?: unknown }).onModuleDestroy;
  if (destroy !== undefined && typeof destroy !== 'function') return;
  Object.defineProperty(instance, 'onModuleDestroy', {
    configurable: true,
    enumerable: existing?.enumerable ?? false,
    writable: existing?.writable ?? true,
    async value(this: object, ...args: unknown[]) {
      try {
        return await destroy?.apply(this, args);
      } finally {
        shutdownCircuitBreakers(this);
      }
    },
  });
}

export function CircuitBreakerDecorator<This, Args extends unknown[], Result>(
  options?: CircuitBreakerOptions,
  fallback?: (this: This, ...args: Args) => AsyncOrSync<Result>,
) {
  return function <Method extends CircuitBreakerMethod<This, Args, Result>>(
    _target: object,
    _propertyKey: string | symbol,
    descriptor: TypedPropertyDescriptor<Method>,
  ) {
    const originalMethod = descriptor.value;

    if (!originalMethod) {
      return descriptor;
    }

    const method = Symbol();
    const createBreaker = (instance: This) => {
      // Opossum 会在传入的选项上初始化缓存，避免不同实例共享内部默认缓存。
      const breaker = new CircuitBreaker<Args, Result>(
        (...args) => originalMethod.apply(instance, args),
        options && { ...options },
      );
      if (fallback) {
        // Opossum 在最后附带错误对象，装饰器的降级函数仍只接收原始参数。
        breaker.fallback((...args) => fallback.apply(instance, args.slice(0, -1) as Args));
      } else {
        breaker.fallback(() => {
          throw new ProjectException('服务不可用');
        });
      }
      return breaker;
    };

    const invoke = function (this: This, ...args: Args): Promise<Result> {
      if ((typeof this !== 'object' || this === null) && typeof this !== 'function') {
        // 脱离对象的调用没有可复用的实例，调用结束后释放临时熔断器。
        const breaker = createBreaker(this);
        return Promise.resolve()
          .then(() => breaker.fire(...args))
          .finally(() => breaker.shutdown());
      }

      let breakers = breakersByInstance.get(this);
      if (!breakers) {
        breakers = new Map();
        installShutdownHook(this);
        breakersByInstance.set(this, breakers);
      }
      let breaker = breakers.get(method) as CircuitBreakerInstance<Args, Result> | undefined;
      if (!breaker) {
        breaker = createBreaker(this);
        breakers.set(method, breaker);
      }
      return breaker.fire(...args);
    };

    descriptor.value = invoke as Method;
    return descriptor;
  };
}
