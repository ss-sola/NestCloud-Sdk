const originals = new WeakMap<Function, Function>();

/** 静态图分析业务函数，执行仍经过原装饰器。弱引用不会把已销毁的应用留在内存中。 */
export function recordTracedMethod(traced: Function, original: Function): void {
  originals.set(traced, originals.get(original) ?? original);
}

export function methodSource(method: Function): string {
  return Function.prototype.toString.call(originals.get(method) ?? method);
}
