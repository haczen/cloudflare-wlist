# 更新记录

## [1.4.0] - 2026-12-07

### 新功能

- 增加「API 管理」页面（`/settings/api`），支持创建、命名、设置有效期和撤销 API 密钥，提供按目录生成的上传、下载和浏览示例。
- API 支持 `Authorization: Bearer wlist_…`，密钥仅在创建时返回，D1 仅保存哈希，并沿用账号与目录权限。
- 新增 Workers 静态资源盘：独立 Worker 保存不超过 20 MiB 的二进制分片，D1 记录文件、顺序和 SHA-256，支持上传、下载、Range、复制、移动、重命名和删除。
- 提供 `extract-workers-assets.mjs` 文件提取工具，支持断点恢复、逐片校验、Unicode 路径和默认拒绝覆盖已有文件。
- 增加 **Set up Workers storage** 手动工作流，复用已有部署凭证创建私有存储与目录，并验证真实上传、分片、下载、Range、校验、删除和鉴权。
- 补充盘与桶的关系展示、容量配额统计，以及配套移动端客户端的使用入口。

### 界面与修复

- 欢迎弹窗沿用站点主题、卡片和按钮样式，适配桌面及移动端。
- 修复主站通过公开地址读取同账户存储 Worker 时返回上游 404 的路由问题，部署模板启用 `global_fetch_strictly_public`。
- 下载首批分片读取失败时，在返回成功响应前报告错误，避免生成空的成功下载。
- 改善守盘助手的 API 地址、密钥格式及上游协议兼容性，完善浏览器直连和错误提示。

### 安全与发布

- 移除含硬编码登录凭证的旧调试脚本，扩展本地配置、数据库、备份、网络记录和日志的忽略规则。
- 更新 DOMPurify、React Router、SheetJS 及 Live2D 工具依赖，修复本次依赖检查发现的已知问题。
- CI 增加凭证检查与 Workers 存储回归测试；发布流程核对版本、使用本文件中的说明，并仅附公开文档、提取脚本和 SHA-256 校验文件。
- 增加安全报告与备份文档；保留 GitHub 凭证扫描及推送保护。
- 自动配置与部署日志减少站点地址、目录、数据库和存储标识等部署信息的输出。

### 升级

1. 备份完整 D1 数据库及存储配置，更新代码后运行 `npm ci`。
2. 使用仓库部署模板的站点可直接重新部署；自行维护 `wrangler.jsonc` 时，加入 `"compatibility_flags": ["global_fetch_strictly_public"]`。
3. 运行 `npm run deploy`，或推送到已配置 Secrets 的 `main` 分支。数据库表在首次访问时自动初始化。
4. 登录后从侧边栏进入「API 管理」。Workers 静态资源盘需另外添加存储和普通虚拟目录，也可运行自动配置工作流。

Workers 静态资源盘受资源数量、CPU、请求及账户配额限制，不能视为无限存储；默认分片下单文件最多 20 GiB。完整限制与提取方法见 [配置文档](public/workers-assets.md)。

## [1.3.0] - 2026-11-20

此前版本说明见 [v1.3.0 Release](https://github.com/haczen/cloudflare-wlist/releases/tag/v1.3.0)。

## [1.2.0] - 2026-11-18

此前版本说明见 [v1.2.0 Release](https://github.com/haczen/cloudflare-wlist/releases/tag/v1.2.0)。

[1.4.0]: https://github.com/haczen/cloudflare-wlist/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/haczen/cloudflare-wlist/releases/tag/v1.3.0
[1.2.0]: https://github.com/haczen/cloudflare-wlist/releases/tag/v1.2.0
