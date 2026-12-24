# Workers 静态资源盘

将文件切为不超过 20 MiB 的二进制分片，保存到一个独立 Worker 的 Static Assets。WList 在 D1 中记录目录、文件大小、分片顺序和 SHA-256，下载时按顺序流式拼接。无需 R2。

## 配置

在「管理面板 → 存储 → 添加存储」选择「Workers 静态资源」，填写：

- **Account ID**：Cloudflare 账户的 32 位 ID。
- **API Token**：限定该账户、包含 `Account / Workers Scripts / Edit` 权限的 API Token。保存在存储凭证中，接口不会将 Token 回传给浏览器。
- **专用 Worker 名称**：例如 `wlist-assets-my-drive`。请使用新名称，避免与 WList 主站或其他服务共用。
- **专用 Worker 地址**：例如 `https://wlist-assets-my-drive.your-subdomain.workers.dev`。子域在 Cloudflare Workers 控制台可查；账户需要先启用 workers.dev。
- **资源数量上限**：免费套餐选 20,000，付费套餐选 100,000。选择付费上限不会自动升级 Cloudflare 套餐。

保存后，为这个存储创建普通虚拟目录并配置目录权限，即可从网站上传。首次上传会创建和发布专用 Worker。每个分片的上传会发布一次新资源清单；因此适合个人归档，频繁写入的场景建议使用对象存储。

WList 主站的 Wrangler 配置需要包含 `"compatibility_flags": ["global_fetch_strictly_public"]`，让主站通过公开地址访问同账户的存储 Worker；部署模板已启用。已有自行维护的配置需要加入该选项并重新部署，否则文件清单正常时下载仍可能遇到上游 404。

处理大分片时建议 WList 主站使用 Workers Paid。免费套餐的单次请求 CPU 时间只有 10 ms，分片编码和校验可能超限；静态资源文件数上限与主站的 CPU 配额是不同限制。

已经使用过的存储盘需要保持原 Account ID、Worker 名称和地址；API Token 可以轮换。发现同名 Worker 不属于当前存储时，WList 会拒绝覆盖。

### 使用仓库部署凭证自动配置

如果已配置 GitHub Actions 自动部署所需的 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`、`ADMIN_PASSWORD`，可在仓库 Actions 中运行 **Set up Workers storage**，填写主站 Worker、专用存储 Worker 和显示名称。工作流会在同一 Cloudflare 账户中添加私有存储及目录，并用临时文件验证上传、分片、下载、Range、SHA-256 和访问权限，完成后删除测试文件。

工作流在 GitHub 内使用现有部署凭证，不会输出 Token；所用 Token 将保存为网站的存储凭证，供之后上传和发布使用。网站当前管理员密码需与仓库 `ADMIN_PASSWORD` 一致。重复运行会复用匹配的存储与目录，不会覆盖其他 Worker 或现有文件。

## 上传与管理

网页会自动将分片大小限制在 20 MiB，并在同一存储内依次上传。刷新后的续传沿用网站上传任务管理器；多标签页及 API 并发发布由 D1 锁保护，遇到忙碌提示可稍后重试。

API 使用现有 `PUT /api/files/{storageId}/{path}` 和 multipart 系列接口。直接 PUT 最多 20 MiB；更大的文件在 `multipart-init` 中提交真实 `size` 和不超过 `20971520` 的 `chunkSize`，上传每片后提交返回的 `etag`。`etag` 是该分片的 SHA-256。

空文件可直接 PUT 空请求体，也可用 `size: 0` 初始化分片后提交 `parts: []` 完成，不会占用静态资源文件数。

新文件完成之前不会出现在目录中。覆盖同名文件时，旧文件保留到新文件分片全部校验通过。失败任务可重试原分片；重复上传相同分片会返回原校验值。取消上传需要调用 `multipart-abort`，主动清理已发布分片。

支持浏览、下载、文件信息、复制、移动、重命名、文件夹和删除。复制与移动复用原二进制分片；删除时仅移除不再被其他文件引用的资源。静态资源盘使用普通目录，不参与 S3 聚合盘。

## 下载和提取脚本

网站下载与 API 下载都经过现有目录鉴权，支持单区间 `Range`、后缀区间和媒体预览。专用 Worker 强制先执行鉴权，直接请求分片 URL 会被拒绝。

页面的下载、预览与复制链接入口返回本站受鉴权的下载地址；私有文件的接收者仍需登录并具有对应下载权限，分享请使用网站的分享功能。

`GET /api/files/{storageId}/{path}?action=manifest` 返回文件大小、分片大小与每片 SHA-256，不返回 Cloudflare 凭证。

仓库提供 Node.js 22 提取脚本：

```powershell
$env:WLIST_API_KEY = '你的 WList API 密钥'
node scripts/extract-workers-assets.mjs https://你的站点 7 "归档/电影.mp4" "D:\下载\电影.mp4"
```

中断后使用同样参数并添加 `--resume`。脚本先校验本地完整分片，再从缺失部分继续；每片下载后验证 SHA-256，全部通过才完成文件。默认拒绝覆盖已有输出文件。公开文件可省略 `WLIST_API_KEY`。这个密钥是 WList API 密钥，与用于发布资源的 Cloudflare API Token 不同。

## 容量、备份与删除

- 单片最多 20 MiB，每个文件最多 1,024 片；默认分片下单文件最多 20 GiB。
- 每个专用 Worker 的资源总数由配置和 Cloudflare 套餐限制共同决定；账户还有 Worker 数量、请求和 CPU 配额。这不是无限存储，也不保证免费套餐能承载所有上传工作负载。
- 每次发布包含当前所有文件以及未结束上传的分片，不依赖旧部署版本保留文件。Cloudflare 发布传播需要时间，刚上传后若暂时读取失败可稍后重试。
- 同名覆盖、复制覆盖、删除和取消上传会尝试清理旧资源；若清理发布暂时失败，文件操作仍会生效，下次成功发布会移除这些未引用资源。
- **文件清单及私有网关密钥保存在本站 D1，必须备份完整 D1 数据库。站内「存储配置备份」不包含这些文件清单，不能代替 D1 备份。**
- 不要通过 Wrangler、控制台或其他工具覆盖专用 Worker 的代码、资源或鉴权设置，也不要手动删除仍被文件引用的分片。
- 删除单个文件或取消上传会发布清理后的资源清单；历史版本的副本由 Cloudflare 保留策略处理。删除存储配置不会删除远端专用 Worker，请先下载/备份文件，再按需在 Cloudflare 控制台删除 Worker。
- 发布中断后锁最长保留 10 分钟；锁释放后重试原上传。长时间不用的失败上传应通过上传任务取消接口清理，避免占用资源配额。

官方依据：[Direct Uploads](https://developers.cloudflare.com/workers/static-assets/direct-upload/)、[平台限制](https://developers.cloudflare.com/workers/platform/limits/)、[资源鉴权](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first)。
