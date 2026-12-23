export function formatPathWithParams(
  path: string,
  args: any[],
  method: string,
): {
  finalPath: string;
  queryString?: string;
  remainingData?: any;
} {
  // 绝对地址的端口与 IPv6 主机都可能包含冒号，只有路由部分使用占位符。
  const route = path.replace(/^https?:\/\/[^/?#]+/i, '');
  const paramMatches = Array.from(route.matchAll(/:([a-zA-Z0-9_]+)/g));
  const paramKeys = paramMatches.map((m) => m[1]);

  let finalPath = path;
  let queryString = '';
  let remainingData: any = undefined;

  const isSingleObjectArg = args.length === 1 && typeof args[0] === 'object' && args[0] !== null;

  if (isSingleObjectArg) {
    const rawArg = args[0] as Record<string, string>;
    const usedKeys = new Set<string>();
    const query: Record<string, string> = {};
    const body: Record<string, any> = {};

    // 替换路径参数
    for (const key of paramKeys) {
      if (!(key in rawArg)) {
        throw new Error(`Missing value for path parameter ':${key}'`);
      }
      finalPath = finalPath.replace(`:${key}`, encodeURIComponent(rawArg[key]));
      usedKeys.add(key);
    }

    // 处理剩余字段
    for (const [k, v] of Object.entries(rawArg)) {
      if (!usedKeys.has(k)) {
        if (method.toUpperCase() === 'GET') {
          query[k] = String(v);
        } else {
          body[k] = v;
        }
      }
    }

    if (Object.keys(query).length > 0) {
      queryString = '?' + new URLSearchParams(query).toString();
    }
    if (Object.keys(body).length > 0) {
      remainingData = body;
    }
  } else {
    // 非对象参数，按顺序替换
    if (args.length < paramKeys.length) {
      throw new Error(`Expected at least ${paramKeys.length} arguments`);
    }

    paramKeys.forEach((key, index) => {
      finalPath = finalPath.replace(`:${key}`, encodeURIComponent(args[index] as string));
    });
  }

  return {
    finalPath,
    queryString,
    remainingData,
  };
}
