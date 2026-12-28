import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextService } from '@/context/context.service';
import { RemoteCall } from '@/http/decorators/remote-call.decorator';
import { RemoteService } from '@/http/decorators/remote-service.decorator';
import { RemoteClientBase } from '@/http/remote-client.base';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('绝对地址调用透传业务请求头，保留已有查询和 JSON 数组正文', async () => {
  vi.stubEnv('no_proxy', '127.0.0.1');
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const inbound = { authorization: 'test', cookie: 'id=test', 'x-custom-identity': 'test' };
  vi.spyOn(ContextService, 'getOptionalReq').mockReturnValue({
    headers: inbound,
  } as unknown as ReturnType<typeof ContextService.getOptionalReq>);

  const requests: Array<{ url?: string; text: string; headers: Record<string, unknown> }> = [];
  await using server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ url: req.url, text, headers: req.headers });
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  @RemoteService('demo')
  class Client extends RemoteClientBase {
    @RemoteCall(origin + '/items/:id?mode=brief#section', 'GET')
    read(id: string, query: { tag: string[] }): Promise<string> {
      return this.self.read(id, query);
    }
    @RemoteCall(origin + '/items', 'POST')
    save(items: number[]): Promise<string> {
      return this.self.save(items);
    }
  }
  const client = new Client();
  await client.read('a/b', { tag: ['a', 'b'] });
  await client.save([1, 2]);
  expect(requests.map(({ url, text }) => [url, text])).toEqual([
    ['/items/a%2Fb?mode=brief&tag=a&tag=b', ''],
    ['/items', '[1,2]'],
  ]);
  for (const { headers } of requests) {
    expect(headers).toMatchObject(inbound);
  }
});
