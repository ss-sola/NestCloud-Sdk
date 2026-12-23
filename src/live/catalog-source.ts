import { isAbsolute, relative } from 'node:path';

// 只关联 SDK 扫描到的本项目导出。其他 Nest 模块、SDK 内置服务和依赖类不进入目录。
const files = new WeakMap<Function, string>();
const originals = new WeakMap<Function, Function>();

export function recordLiveType(type: Function, file: string): void {
  const local = relative(process.cwd(), file).replaceAll('\\', '/');
  if (isAbsolute(local) || /(?:^|\/)(?:\.\.|node_modules|__tests__)(?:\/|$)/.test(local)) return;
  if (!files.has(type) || !local.endsWith('/index.js')) files.set(type, local);
}

export function liveTypeFile(type: Function): string | undefined {
  return files.get(type);
}

/** 静态图分析业务函数，执行仍经过原装饰器。弱引用不会把已销毁的应用留在内存中。 */
export function recordTracedMethod(traced: Function, original: Function): void {
  originals.set(traced, originals.get(original) ?? original);
}

export function methodSource(method: Function): string {
  return Function.prototype.toString.call(originals.get(method) ?? method);
}
