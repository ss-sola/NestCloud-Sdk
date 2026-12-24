import { getLocalIp } from '@/common/utils/network.util';
import { ConfigKeys } from './config-keys';
import { getConfig } from './config.service';

/** 启动阶段解析一次实例地址。显式指定主机时无需枚举本机网卡。 */
export function resolveServiceHost(): string {
  return getConfig<string>(ConfigKeys.ServiceHost, '', false).trim() || getLocalIp();
}
