# NestCloud-Sdk 维护约定

- 本仓库提供共享包 `@nest-cloud/sdk`。将可复用的启动、日志、配置、服务发现和通用中间件维护在 `src/`，业务服务负责自身的业务逻辑。
- 修改公共导出、配置、跨服务协议、事务或追踪行为时，检查 NestCloud 与 SolaCloud 消费方的兼容性。更新对应的模块文档；`docs/` 按能力拆分，README 用于导航和接入。
- 使用现有的配置、日志和远程调用接口。声明新增配置的默认值、校验与降级行为。会话签名密钥及 Redis 凭据从部署配置获取。
- 行为测试位于 `src/__tests__/`。对可复现问题添加回归测试。数据库集成测试使用显式提供的专用 PostgreSQL 测试地址。
- 在根目录运行 `pnpm lint`、`pnpm test`、`pnpm tsgo` 和 `pnpm build`。向其他包提供的声明依赖放入 `dependencies`。
- 安装开发依赖时 Husky 自动启用 `pre-commit`。提交时 lint-staged 格式化已暂存文件，并对匹配的代码执行 oxlint。

## 目录与模块边界

- SDK 维持单包 `@nest-cloud/sdk`。生产代码按能力放入 `src/` 的一级模块，目录分工见 [SDK 模块与依赖](./docs/模块与依赖.md)。功能专属的常量、类型、装饰器、工具与实现放在一起，多个模块共用的基础能力才放入 `common/`。
- 每个主要模块用 `index.ts` 声明业务可用的导出，`src/index.ts` 只汇总模块出口。SDK 内部依赖具体文件，不通过根入口、自己的包名、测试入口或编译目录反向导入。模块之间和模块内部均禁止循环依赖，包括类型依赖。
- 应用通过包根入口使用 SDK。集成测试可以使用 `@nest-cloud/sdk/testing`。不得新增指向 `@nest-cloud/sdk/dist/`、SDK 源码或依赖目录的导入。调整公开 API 时核对类型和运行时导出，保留兼容性并同步消费者。
- 测试按能力镜像到 `src/__tests__/<模块>/`，跨模块架构检查放在 `src/__tests__/architecture/`。正式文档对应 `docs/<模块>/`，移动文件时更新入口、测试、文档导航与消费项目的相关链接。保留独立的 `docs/plan/` 过程记录。
- 目录或出口变更后，在干净的编译目录中构建，执行依赖图和公开契约回归测试，再让 NestCloud、SolaCloud 按各自的锁文件重新安装本地 SDK、构建并联调。避免旧产物遮蔽错误路径。

## Git 分支约束

- `dev/master` 是项目的主开发分支。新功能在 `feature/*` 分支上开发，完成后可合入 `dev/master`。
- 修复 bug 统一使用固定分支 `feature/test`，修复完成后可合入 `dev/master`。
- `dev/master` 和 `master` 均通过 GitHub Pull Request 更新，合并前须通过 lint、测试、类型检查和构建。
- PR 合并后，删除本次合入的 `feature/*` 本地分支及其对应的远端分支（如存在）。删除前须确认待删分支的最新提交已包含在远端 `dev/master` 中。固定分支 `feature/test` 在本地和远端均须保留。
- `master` 用于打包和创建发布标签。发布 PR 必须从本仓库的 `dev/master` 发起，检查通过后使用 **Squash and merge**（压缩合并），使每次发布在 `master` 上只新增一条提交记录。

## 发布版本约束

- 收到打版本标签的要求时，先从目标标签去掉前缀 `v`，将本仓库根目录 `package.json` 的 `version` 同步为该版本。例如标签 `v1.1.0` 对应 `1.1.0`。如果依赖解析受影响，同步更新锁文件。
- NestCloud-Sdk、NestCloud 和 SolaCloud 联合发布时，逐仓核对根版本号，三个仓库必须一致。各子包按自身版本策略维护。
- 版本修改先通过 PR 合入 `dev/master`，再从 `dev/master` 向 `master` 提交发布 PR。检查通过后按分支约束压缩合并。联合发布时，全部目标仓库合入后再打标签。
- 打标签前直接读取远端 `master` 发布提交中的根 `package.json`，核对版本号与目标标签一致。任何不一致都要先修正。只在该发布提交上创建附注标签，推送后回读远端标签指向及对应的根版本号。
- 已推送的标签需要移动时，先取得明确授权，核对原标签对象和目标提交。仅在远端仍指向已核对的原标签对象时更新，禁止覆盖他人的新指向。

## Git 提交信息约束

- 根据代码变更生成符合 Conventional Commits 规范的 Git 提交信息。
- 格式为 `<type>: <subject>`。
- `type` 仅使用 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`chore`。
- `subject` 使用中文，50 字以内，不加句号。
- 只输出提交信息，不要额外内容。
