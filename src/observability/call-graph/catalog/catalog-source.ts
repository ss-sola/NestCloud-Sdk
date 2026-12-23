import { isAbsolute, relative } from 'node:path';

// 只关联 SDK 扫描到的本项目导出。其他 Nest 模块、SDK 内置服务和依赖类不进入目录。
const files = new WeakMap<Function, string>();

export function recordLiveType(type: Function, file: string): void {
  const local = relative(process.cwd(), file).replaceAll('\\', '/');
  if (isAbsolute(local) || /(?:^|\/)(?:\.\.|node_modules|__tests__)(?:\/|$)/.test(local)) return;
  if (!files.has(type) || !local.endsWith('/index.js')) files.set(type, local);
}

export function liveTypeFile(type: Function): string | undefined {
  return files.get(type);
}
