import { ModuleMetadata, Type } from '@nestjs/common';
import { getConfig } from '@/config/config.service';
import { ConfigKeys } from '@/config/config-keys';
import { RegistryClientModule } from '../registry.module';
import { enableAutoRegister, markAutoRegister } from '../auto-register.metadata';

type ModuleClass = Type<unknown>;
type ModuleImports = NonNullable<ModuleMetadata['imports']>;

function getModuleImports(target: object): ModuleImports {
  return (Reflect.getMetadata('imports', target) as ModuleImports | undefined) ?? [];
}

export function EnableAutoRegister({ productionOnly = false } = {}) {
  return (target: ModuleClass) => {
    markAutoRegister(target, productionOnly);

    // 自动将 RegistryClientModule 注入到宿主模块的 imports 中
    const existingImports = getModuleImports(target);
    const registryModule = RegistryClientModule.registerAsync({
      useFactory: () => ({
        registryUrl: getConfig<string[]>(
          ConfigKeys.RegistryUrl,
          undefined,
          enableAutoRegister(target),
        ),
        controlPlaneToken: getConfig<string | string[]>(ConfigKeys.ControlPlaneToken, '', false),
        serviceName: getConfig<string>(ConfigKeys.ServiceName),
        metadata: getConfig<Record<string, unknown>>(ConfigKeys.ServiceMetadata, {}, false),
        heartbeatInterval: getConfig<number>(ConfigKeys.HeartbeatInterval, undefined, false),
        syncInterval: getConfig<number>(ConfigKeys.SyncInterval, undefined, false),
      }),
    });
    Reflect.defineMetadata('imports', [...existingImports, registryModule], target);
  };
}
