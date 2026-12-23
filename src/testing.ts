/** 仅供集成测试装配内存中的 Nest 模块，应用启动请使用根入口 bootstrap。 */
export { prepareLiveRuntime } from './observability/runtime';
export { recordLiveType } from './observability/call-graph/catalog/catalog-source';
