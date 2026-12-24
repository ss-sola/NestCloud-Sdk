import { networkInterfaces, type NetworkInterfaceInfo } from 'os';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveServiceHost } from '@/config/service-host';

vi.mock('os', async (original) => ({
  ...(await original<typeof import('os')>()),
  networkInterfaces: vi.fn(),
}));

function address(ip: string, internal = false): NetworkInterfaceInfo {
  return {
    address: ip,
    family: ip.includes(':') ? 'IPv6' : 'IPv4',
    internal,
  } as NetworkInterfaceInfo;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(networkInterfaces).mockReset();
});

it.each(['127.0.0.1', 'orders.internal', '2001:db8::10'])(
  '使用显式 ServiceHost %s，不读取网卡',
  (host) => {
    vi.stubEnv('ServiceHost', '  ' + host + '  ');
    expect(resolveServiceHost()).toBe(host);
    expect(networkInterfaces).not.toHaveBeenCalled();
  },
);

it.each([undefined, '', '   '])('ServiceHost 为 %s 时优先选择普通非回环 IPv4', (value) => {
  vi.stubEnv('ServiceHost', value);
  vi.mocked(networkInterfaces).mockReturnValue({
    local: [address('127.0.0.1', true), address('::1', true)],
    tunnel: [address('198.18.0.1'), address('198.19.0.1')],
    link: [address('169.254.3.5')],
    ethernet: [address('2001:db8::7'), address('192.168.2.12'), address('10.1.1.1')],
  });
  expect(resolveServiceHost()).toBe('192.168.2.12');
});

it('只有特殊网段时保留可用 IPv4，没有非回环 IPv4 时回退到本机', () => {
  vi.stubEnv('ServiceHost', undefined);
  vi.mocked(networkInterfaces)
    .mockReturnValueOnce({ link: [address('169.254.1.2')] })
    .mockReturnValueOnce({
      local: [address('127.0.0.1', true)],
      ethernet: [address('2001:db8::1')],
    });
  expect(resolveServiceHost()).toBe('169.254.1.2');
  expect(resolveServiceHost()).toBe('127.0.0.1');
});
