function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function queryValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text !== undefined) return text;
    } catch {
      // 不在参数错误中回显业务数据。
    }
  }
  throw new TypeError('RPC 查询参数无法序列化');
}

function encodeQuery(input: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item != null) params.append(key, queryValue(item));
    }
  }
  return params.toString();
}

export function formatPathWithParams(
  path: string,
  args: any[],
  method: string,
): {
  finalPath: string;
  queryString?: string;
  remainingData?: any;
} {
  // 只在路径内识别占位符，不匹配 IPv6、端口、已有查询或片段中的冒号。
  const authority = path.match(/^https?:\/\/[^/?#]+/i)?.[0] ?? '';
  const route = path.slice(authority.length);
  const pathname = route.split(/[?#]/, 1)[0];
  const first: unknown = args[0];
  const named = args.length === 1 && isRecord(first) ? first : undefined;
  const used = new Set<string>();
  let index = 0;
  const resolved = pathname.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
    const value: unknown = named
      ? Object.getOwnPropertyDescriptor(named, key)?.value
      : args[index++];
    if (value == null || value === '')
      throw new Error(`Missing value for path parameter ':${key}'`);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new TypeError(`Invalid value for path parameter ':${key}'`);
    }
    used.add(key);
    return encodeURIComponent(value);
  });
  let finalPath = authority + resolved + route.slice(pathname.length);

  // 单对象调用从副本移除路径字段；位置参数只允许再跟一份独立的查询或正文。
  if (args.length > index + 1) throw new TypeError('RPC 路径参数之后只能传一个查询对象或正文');
  let data: unknown = args[index];
  if (named && used.size) {
    const rest = Object.entries(named).filter(([key]) => !used.has(key));
    data = rest.length ? Object.fromEntries(rest) : undefined;
  }
  let queryString = '';
  if (data === undefined) return { finalPath, queryString, remainingData: undefined };
  if (method.toUpperCase() !== 'GET') {
    if (!isRecord(data) && !Array.isArray(data)) throw new TypeError('RPC 正文必须是对象或数组');
    return { finalPath, queryString, remainingData: data };
  }
  if (!isRecord(data)) throw new TypeError('GET 查询参数必须是对象');
  const query = encodeQuery(data);
  if (query) {
    // 调用方拼接 finalPath + queryString，新增查询必须位于片段之前。
    const hash = finalPath.indexOf('#');
    const fragment = hash === -1 ? '' : finalPath.slice(hash);
    if (hash !== -1) finalPath = finalPath.slice(0, hash);
    const queryStart = finalPath.indexOf('?');
    let separator = '?';
    if (queryStart !== -1) {
      separator = queryStart === finalPath.length - 1 || finalPath.endsWith('&') ? '' : '&';
    }
    queryString = separator + query + fragment;
  }
  return { finalPath, queryString, remainingData: undefined };
}
