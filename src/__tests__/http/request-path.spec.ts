import { describe, expect, it } from 'vitest';
import { formatPathWithParams } from '@/http/utils/request-path.util';

describe('RPC 请求参数', () => {
  it('只替换路径中的占位符，保留端口、已有查询和片段', () => {
    const path = 'https://[::1]:8080/items/:id/:id?at=12:30&tag=first#part:two';
    const input = Object.freeze({ id: 'a/b', tag: ['a&b', '中文'], page: 0, active: false });
    const { finalPath, queryString, remainingData } = formatPathWithParams(path, [input], 'GET');
    const url = new URL(finalPath + queryString);
    expect(url.pathname).toBe('/items/a%2Fb/a%2Fb');
    expect(url.searchParams.getAll('tag')).toEqual(['first', 'a&b', '中文']);
    expect(url.searchParams.get('at')).toBe('12:30');
    expect(url.searchParams.get('page')).toBe('0');
    expect(url.searchParams.get('active')).toBe('false');
    expect(url.hash).toBe('#part:two');
    expect(remainingData).toBeUndefined();
  });

  it('位置参数之后可传查询对象，嵌套对象使用 JSON，跳过空缺值', () => {
    const filter = { ids: [1, 2], name: 'red blue' };
    const result = formatPathWithParams(
      '/teams/:team/items/:id?mode=brief',
      ['one', 2, { filter, extra: undefined, empty: '', missing: null, tags: ['x', 'y'] }],
      'GET',
    );
    expect(result.finalPath).toBe('/teams/one/items/2?mode=brief');
    const url = new URL(result.finalPath + result.queryString, 'https://example.invalid');
    expect([...url.searchParams]).toEqual([
      ['mode', 'brief'],
      ['filter', JSON.stringify(filter)],
      ['empty', ''],
      ['tags', 'x'],
      ['tags', 'y'],
    ]);
  });

  it('不改写已有编码，查询末尾有分隔符时不重复添加', () => {
    for (const path of ['/items?', '/items?q=a%20b&']) {
      const result = formatPathWithParams(path, [{ q: 'x+y' }], 'GET');
      expect(result.finalPath + result.queryString).toBe(path + 'q=x%2By');
    }
  });

  it('拒绝不可序列化的嵌套查询，错误不回显输入值', () => {
    const filter: Record<string, unknown> = {};
    filter.self = filter;
    expect(() => formatPathWithParams('/items', [{ filter }], 'GET')).toThrow(
      'RPC 查询参数无法序列化',
    );
  });

  it.each(['POST', 'PUT', 'DELETE'])('%s 保留数组、空正文对象和路径之外的字段类型', (method) => {
    const items = [{ id: 1 }, { id: 2 }];
    for (const body of [items, [], {}]) {
      expect(formatPathWithParams('/items', [body], method).remainingData).toEqual(body);
      expect(formatPathWithParams('/items/:id', [7, body], method).remainingData).toEqual(body);
    }
    const input = Object.freeze({ id: 7, items, enabled: false, note: null });
    expect(formatPathWithParams('/items/:id', [input], method)).toEqual({
      finalPath: '/items/7',
      queryString: '',
      remainingData: { items, enabled: false, note: null },
    });
    expect(formatPathWithParams('/items/:id', [{ id: 7 }], method).remainingData).toBeUndefined();
    expect(formatPathWithParams('/items/:id', [7], method).remainingData).toBeUndefined();
  });

  it('不丢弃多余参数，不将非法路径参数或无字段名的 GET 数组转成字符串', () => {
    for (const args of [[], [{}], [{ id: null }], [{ id: '' }], [undefined], [{ id: [1] }]]) {
      expect(() => formatPathWithParams('/items/:id', args, 'GET')).toThrow(/path parameter ':id'/);
    }
    expect(() => formatPathWithParams('/items/:id', [1, 'extra'], 'GET')).toThrow(
      'GET 查询参数必须是对象',
    );
    expect(() => formatPathWithParams('/items', [[1, 2]], 'GET')).toThrow('GET 查询参数必须是对象');
    expect(() => formatPathWithParams('/items', [{}, {}], 'POST')).toThrow('只能传一个');
    expect(() => formatPathWithParams('/items/:id', [1, {}, {}], 'GET')).toThrow('只能传一个');
  });
});
