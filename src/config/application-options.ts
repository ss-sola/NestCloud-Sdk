import type { Type } from '@nestjs/common';

/** 配置加载只依赖应用类和校验类，不持有启动器、HTTP 或调用图配置。 */
type ApplicationOptions = { AppModule: Type<unknown>; validateConfig?: new () => object };
const options = {} as ApplicationOptions;

export function getOptions() {
  return options;
}

export function setOptions(newOptions: ApplicationOptions) {
  options.AppModule = newOptions.AppModule;
  options.validateConfig = newOptions.validateConfig;
}
