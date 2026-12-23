import type { AxiosError, Method } from 'axios';
import { RemoteException } from '@/exception/global.exception';

export function handleAxiosError(error: AxiosError, method: Method, url: string): never {
  if (error.response) {
    // 服务端返回错误响应 (4xx/5xx)
    throw new RemoteException(
      `远程调用失败 [${method.toUpperCase()} ${url}] - ` +
        `状态码: ${error.response.status}, ` +
        `响应: ${JSON.stringify(error.response.data)}`,
    );
  } else if (error.code === 'ECONNABORTED') {
    // 请求超时
    throw new RemoteException(
      `远程调用超时 [${method.toUpperCase()} ${url}] - ` +
        `请求超过 ${error.config?.timeout ?? '未知'}ms 未收到响应`,
    );
  } else if (error.request) {
    // 请求已发出但没有收到响应
    throw new RemoteException(
      `远程调用无响应 [${method.toUpperCase()} ${url}] - ` +
        `请求已发送但未收到响应，可能是网络问题或服务不可达`,
    );
  } else {
    // 其它错误（配置错误、序列化错误等）
    throw new RemoteException(`远程调用异常 [${method.toUpperCase()} ${url}] - ${error.message}`);
  }
}
