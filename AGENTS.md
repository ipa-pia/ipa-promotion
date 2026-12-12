# 推广应用开发入口

这是根目录 Nuxt 应用。先从 `nuxt.config.ts`、[项目脚本](package.json) 和当前部署使用的认证配置确认功能路径，再参照 [README](README.md)。模板中的其他可选配置未必在当前实例启用。

## 改动入口

- 推广界面与表单联动从 `app/`、`shared/contracts/` 和 [表单逻辑](server/utils/promotion-form.ts) 核对。服务端路由在 `server/api/promotion/`，管理员权限查 [promotion-admin](server/utils/promotion-admin.ts)。
- 身份解析查 [auth-identity](server/utils/auth-identity.ts)。改动同时检查匿名、普通用户和有权限用户的差异，避免从客户端状态推断写权限。
- MCP 的工具、认证和数据读写边界见 [设计说明](docs/mcp-design.md)。工具入口与查询适配分别在 `server/utils/mcp.ts` 和 `server/utils/mcp-data-access.ts`。共享模块承载的通用协议优先复用，推广业务权限仍在服务端检查。

## 验证

- 可用 `pnpm exec vitest run server/utils/auth-identity.test.ts server/utils/auth-routes.test.ts server/utils/mcp.test.ts` 检查相关行为。更大范围变更使用 `pnpm test` 和 `pnpm lint`。
- 按目标 provider 选择 `pnpm typecheck` 或 `pnpm typecheck:supabase`，记录实际覆盖的配置。
- `pnpm test:mcp` 是单独的集成检查。先看 [验收条件](docs/mcp-acceptance.md)，确认环境、授权与测试数据。不要在日志和样例保留凭据。数据库变更、部署和真实业务写入另行确认。
