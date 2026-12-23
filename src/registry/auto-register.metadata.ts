import { getConfig } from '@/config/config.service';
import { ConfigKeys } from '@/config/config-keys';
import { PRODUCTION_NODE_ENV } from '@/config/environment.constants';

/** 装饰器和注册客户端共用元数据，判断启用状态时不加载 Nest 模块。 */
const MARK_KEY = Symbol('EnableAutoRegister');
export function markAutoRegister(target: object, productionOnly: boolean) {
  Reflect.defineMetadata(MARK_KEY, { productionOnly }, target);
}

export function enableAutoRegister(target: object) {
  const options = Reflect.getMetadata(MARK_KEY, target) as { productionOnly: boolean } | undefined;
  return (
    !!options &&
    (!options.productionOnly || getConfig<string>(ConfigKeys.NodeEnv, '') === PRODUCTION_NODE_ENV)
  );
}
