import * as os from 'os';
import { Logger } from '@nestjs/common';

const logger = new Logger('CommonUtil');

export function getLocalIp() {
  let fallback: string | undefined;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const net of addresses ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      // 链路本地地址和代理虚拟网卡常用的基准测试网段只在没有其他 IPv4 时使用。
      if (!/^(?:169\.254|198\.1[89])\./.test(net.address)) return net.address;
      fallback ??= net.address;
    }
  }
  return fallback ?? '127.0.0.1';
}

export function isSameService(urlA: string, urlB: string): boolean {
  try {
    const localIp = getLocalIp();

    const normalizeHost = (hostname: string) => {
      if (hostname === 'localhost' || hostname === '127.0.0.1') {
        return localIp;
      }
      return hostname;
    };

    const uA = new URL(urlA);
    const uB = new URL(urlB);

    const hostA = normalizeHost(uA.hostname);
    const hostB = normalizeHost(uB.hostname);

    return (
      uA.protocol === uB.protocol &&
      (uA.port || getDefaultPort(uA.protocol)) === (uB.port || getDefaultPort(uB.protocol)) &&
      hostA === hostB
    );
  } catch (e) {
    logger.error(
      `Error in isSameService: ${e instanceof Error ? e.message : String(e)}`,
      e instanceof Error ? e.stack : undefined,
    );
    return false;
  }
}

export function getDefaultPort(protocol: string): string {
  switch (protocol) {
    case 'http:':
      return '80';
    case 'https:':
      return '443';
    default:
      return '';
  }
}
