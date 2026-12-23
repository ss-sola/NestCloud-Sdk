# NestCloud-Sdk 维护约定

- 本仓库提供共享包 `@nest-cloud/sdk`。将可复用的启动、日志、配置、服务发现和通用中间件维护在 `src/`，业务服务负责自身的业务逻辑。
- 修改公共导出、配置、跨服务协议、事务或追踪行为时，检查 NestCloud 与 SolaCloud 消费方的兼容性。更新对应的模块文档；`docs/` 按能力拆分，README 用于导航和接入。
- 使用现有的配置、日志和远程调用接口。声明新增配置的默认值、校验与降级行为。会话签名密钥及 Redis 凭据从部署配置获取。
- 行为测试位于 `src/__tests__/`。对可复现问题添加回归测试。数据库集成测试使用显式提供的专用 PostgreSQL 测试地址。
- 在根目录运行 `pnpm lint`、`pnpm test`、`pnpm tsgo` 和 `pnpm build`。向其他包提供的声明依赖放入 `dependencies`。
- 安装开发依赖时 Husky 自动启用 `pre-commit`。提交时 lint-staged 格式化已暂存文件，并对匹配的代码执行 oxlint。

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
