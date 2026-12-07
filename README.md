<a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-%E7%A4%BE%E5%8C%BA-FFB003?style=flat-square" alt="LINUX DO 社区" /></a>

# WList — 跑在 Cloudflare 上的多网盘聚合存储中心

<img src="public/favicon.svg" width="86" align="right" alt="WList Logo：毛茸茸小狗坐在云上听音乐" />

[![CI](https://github.com/haczen/cloudflare-wlist/actions/workflows/ci.yml/badge.svg)](https://github.com/haczen/cloudflare-wlist/actions/workflows/ci.yml)
[![Deploy](https://github.com/haczen/cloudflare-wlist/actions/workflows/deploy.yml/badge.svg)](https://github.com/haczen/cloudflare-wlist/actions/workflows/deploy.yml)
[![Release](https://github.com/haczen/cloudflare-wlist/actions/workflows/release.yml/badge.svg)](https://github.com/haczen/cloudflare-wlist/releases)
[![Latest Release](https://img.shields.io/github/v/release/haczen/cloudflare-wlist?display_name=tag&sort=semver)](https://github.com/haczen/cloudflare-wlist/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F6821f?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

一个开源、自托管的私有云盘门户：把散落在各家对象存储和网盘里的文件，聚合成**一棵统一的目录树**，配上用户体系、目录权限、在线预览、文件分享、跨桶聚合上传和 **AI 守盘助手**。运行在 Cloudflare Workers + D1 上，**无需自行维护服务器**，可从免费额度起步；实际容量、请求与计算成本取决于套餐和存储后端。

**v1.4.0** 新增「API 管理」页面、API 密钥、Workers 静态资源盘和可校验的文件提取脚本，并统一欢迎弹窗与站点主题。查看 [完整更新记录](CHANGELOG.md) 或 [最新 Release](https://github.com/haczen/cloudflare-wlist/releases/latest)。

```
 ┌────────────────────────── WList ──────────────────────────┐
 │                                                            │
 │   📂 公开图库 🌐        📂 私人备份        📦 传输盘 🌐     │
 │      📂 壁纸                📂 备份集                        │
 │                                                            │
 │   （用户只看到目录树 —— 底层挂在哪个盘完全透明）              │
 └──────────┬───────────────┬───────────────┬─────────────────┘
            │               │               │
      Cloudflare R2    Workers Assets   OneDrive / Google Drive
        S3/OSS/COS      WebDAV 任意      百度网盘 / 阿里云盘 / Telegram
```

## 目录

- [特色亮点](#特色亮点) · [特性](#特性)
- [快速部署（约 5 分钟）](#快速部署约-5-分钟) · [持续部署](#持续部署可选) · [移动端客户端](#移动端客户端) · [可选集成](#github-登录可选)（GitHub 登录 / Telegram / S3 配置）
- [API 与自动化](#api-与自动化) · [Workers 静态资源盘](#workers-静态资源盘) · [安全与备份](#安全与备份)
- [守盘助手（AI 看板娘）](#守盘助手ai-看板娘)
- [使用模型](#使用模型) · [常见问题](#常见问题-faq) · [技术栈](#技术栈)
- [更新日志](#更新日志) · [Star History](#star-history)

## 特色亮点

- **从免费额度起步**：Workers + D1 + 静态资源托管，push 到 main 即自动部署（GitHub Actions）；大文件处理和高频访问应结合套餐配额评估
- **大文件跨桶存储**：聚合盘可将文件分片分配到多个桶，文件大小受成员桶剩余容量及平台限制共同约束
- **网页与 API 共用权限**：「API 管理」提供密钥创建、过期、撤销与调用示例，备份和自动上传脚本可直接使用
- **无需 R2 的 Workers 静态资源盘**：独立 Worker 保存二进制分片，D1 维护清单，下载支持 Range 与 SHA-256 校验
- **传输盘 = 临时文件中转站**：不登录、拖进去、拿链接、7 天自动清理 —— 跨设备传大文件的零成本方案
- **Telegram 也可以是你的云盘**：Bot 收文件转存、上传完成通知、TG 收藏夹当聚合盘成员
- **桶对用户完全隐形**：授权的最小单位是「虚拟目录」，而不是某个存储后端
- **全类型在线预览**：点开任何文件都进预览——未知扩展名自动做内容嗅探（文本直接渲染、二进制给下载引导）；ZIP 只拉尾部目录秒开；传输盘视频支持拖进度条（HTTP Range）
- **守盘助手**：右下角的 Live2D 看板娘（5 款官方形象任选）会眨眼、自己挑动作玩（跳舞 / 摇头 / 被捏脸…外加程序化小跳/摇摆/弹跳）、视线全程跟随鼠标；接入任意 OpenAI 兼容模型后可对话，支持**用户接入自己的 Key 无限畅聊**
- 三套主题（白 / 黑 / 暖）**圆形扩散转场**切换、全站色彩统一走主题令牌、站点 Logo（坐云听歌的小狗）—— 开箱即是成品站

## 特性

**聚合多种存储后端**（统一一套 API，接新盘只要填配置）
- S3 兼容：AWS S3 / Cloudflare R2 / Backblaze B2 / 阿里 OSS / 腾讯 COS / MinIO
- WebDAV：坚果云、TeraCloud、任意自建
- 网盘驱动：OneDrive（含世纪互联）、Google Drive、百度网盘、阿里云盘
- Telegram：Bot Token + Chat ID 即成一块盘（文件以消息形式存进收藏夹，≤20MB/条）
- Workers 静态资源：独立 Worker + Static Assets + D1 文件清单；单片最多 20 MiB，支持普通虚拟目录与 API，详见[配置文档](public/workers-assets.md)

**虚拟目录树**（桶对用户完全隐形）
- 管理员侧边栏「目录」旁的 ＋ 按钮直接新建顶层目录，也可在任意目录下建子目录
- 支持「普通盘」（整个目录落在一个桶）与「聚合盘」（见下）两种模式，可随时互转
- **每个盘存到哪些桶一目了然**：管理面板「盘」tab 列出全部盘的存储方式与目标桶；侧边栏盘名下标注 `单独 · 桶名` / `分开 · 桶A + 桶B`；**编辑盘时也能看到**——普通盘显示「存到桶：xxx · 桶内路径 /xxx」，聚合盘成员桶逐个列出并标记「分片到此」
- **桶容量配额**：每个桶可填容量配额，统计弹窗显示「已用 / 剩余」进度条（>90% 琥珀色、超额标红），并按盘分组列出各盘在该桶的占用大小
- 目录可标记「公开」，访客无需登录即可浏览
- 用户分配到的是**目录**而非桶，浏览 / 下载 / 上传三项权限独立控制

**聚合盘 —— 大文件跨桶切片**（在多个成员桶之间分配容量）
- 上传时自动切片、轮询平分到全部成员桶；分片藏在 `.wlistpool/` 隐藏子树，正常浏览不可见
- 下载时 Worker 顺序拉取分片拼回完整原件，对用户就是普通文件；**支持 HTTP Range**（传输盘视频可拖进度条）
- 分片大小自适应（默认 256MB，保证单文件 ≤40 片 —— Workers 免费版单请求 50 子请求上限）
- 每片走预签名直传（multipart），失败自动回退代理转发；上传中断刷新页面可续传
- 聚合盘根目录可直接在线新建文本文件（≤2MB 服务端直存，编辑器保存即入盘）

**传输盘 —— 免登录公共中转**
- 聚合盘 + 公开 + 允许访客上传 = 传输盘：**不登录即可上传、下载**；删除需登录且**仅限自己上传的文件**（游客不能删任何人的文件）
- 拖拽到页面任意位置 / Ctrl+V 粘贴 / 断网刷新续传
- 文件保留 7 天，到期自动清理（访问目录时惰性触发 + 每日 Cron 兜底），清理完自动 Telegram 通知
- 私有聚合盘不参与清理，是永久存储

**Telegram 集成**
- 把文件直接发给 Bot（≤20MB）→ 自动转存进传输盘
- `/list` 列出传输盘文件、`/link` 直接取下载直链
- 上传完成推送、7 天清理结果推送（仅白名单 Chat 可用）
- TG 可作为聚合盘成员：上传时勾选「云桶 + Telegram」，TG 分片 15MB 走收藏夹（**管理员专属选项**，单文件 >600MB 自动降级纯云桶）

**上传引擎**
- 多任务并发（3 文件同时传），任务面板统一管理（暂停 / 取消 / 重试）
- 分片断点续传 + 刷新/断网恢复（localStorage + IndexedDB 持久化）
- 传过的内容自动校验，重传同一文件给出明确提示而非静默忽略
- 支持 0 字节空文件

**多用户体系**
- 账号密码（PBKDF2）+ GitHub OAuth 登录
- 个人资料：昵称、个性签名、头像、自助改密
- 管理面板：用户增删、禁用、角色、目录授权，全量审计日志

**文件操作与预览**
- 重命名、移动（虚拟目录树视角）、复制直链、批量删除 / 下载、离线下载（URL 转存）
- 在线新建 / 编辑文本文件（Markdown、代码、JSON…）
- 预览全家桶：图片（网格缩略图）、视频（时长+拖进度）、音频、PDF、Markdown、代码高亮、Office、ZIP 目录（只拉尾部秒开）、**未知类型内容嗅探**（前 64KB 判定文本/二进制）
- 支持直传的后端可使用签名链接；聚合盘和 Workers 静态资源盘通过 Worker 代理拼接或读取，保留目录鉴权并支持 HTTP Range

**分享**
- 任意文件 / 目录生成分享链接，支持访问密码、有效期、自定义令牌、二维码
- WebDAV 服务端：把整个门户挂载为系统磁盘（`/dav/<目录>`）

## 快速部署（约 5 分钟）

```bash
git clone https://github.com/haczen/cloudflare-wlist.git
cd cloudflare-wlist
npm install
cp wrangler.jsonc.example wrangler.jsonc   # 改里面的管理员密码
npx wrangler d1 create wlist               # 把返回的 database_id 填进 wrangler.jsonc
npm run deploy
```

部署成功后绑定你自己的域名（或先用 `*.workers.dev`），打开站点用 `wrangler.jsonc` 里设置的管理员账号登录，添加第一个存储桶，创建第一个目录 —— 完事。

> 首次登录会用环境变量里的管理员账号自动建号；数据表在首次访问时自动建（`migrations/schema.sql` 仅作参考，无需手动执行）。之后可在「个人资料」里改密码，或在管理面板创建更多用户。

### 持续部署（可选）

fork 后在仓库 Settings → Secrets 配置 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `ADMIN_PASSWORD`，变量 `DATABASE_ID`，push 到 main 即自动部署（`.github/workflows/deploy.yml`）。`wrangler.jsonc` 已 gitignore，CI 从 example 模板生成。

**CI / Release**：所有分支 push / PR 自动跑凭证检查、typecheck、Workers 存储测试与 build（`ci.yml`）。发布时先更新 `package.json`、锁文件和 [CHANGELOG.md](CHANGELOG.md)，再打对应的 `v*` 标签，例如 `git tag v1.4.0 && git push origin v1.4.0`。发布流程会核对标签和版本，使用人工整理的更新说明，附 API 文档、Workers 文档、提取脚本和 SHA-256 校验文件；不上传本机配置、数据库或构建目录。

### API 与自动化

登录站点后点击侧边栏 **API 管理**（`/settings/api`），创建带名称和可选过期时间的密钥。完整密钥只显示一次，服务端仅存哈希；普通用户密钥沿用账号已有目录权限，管理员密钥拥有管理员权限，每个账号最多 20 个，可随时撤销。

```bash
export WLIST_API_KEY='在 API 管理中创建的密钥'
curl -H "Authorization: Bearer $WLIST_API_KEY" \
  'https://wlist.example.com/api/folders'
```

上传、下载、文件列表、分片上传、目录管理、重命名、移动、删除、分享和聚合盘均可通过网站现有 API 使用，各操作仍遵守目录和管理员权限。接口路径、请求体及完整示例见 **[API 文档](public/api.md)**；站点自身也提供 `/api.md`。密钥请放在本机环境变量或 CI Secrets 中。

### Workers 静态资源盘

在「管理面板 → 存储 → 添加存储」选择 **Workers 静态资源**，填写 Cloudflare Account ID、仅授权目标账户 Workers Scripts 编辑权限的 API Token、新的专用 Worker 名称及 workers.dev 地址，再创建普通虚拟目录。该盘与 WList 主站使用不同 Worker，首次上传会创建并发布存储 Worker。

已配置 GitHub 自动部署的仓库也可在 **Actions → Set up Workers storage → Run workflow** 中填写名称，一次完成私有存储、目录和实际传输验证。它会复用部署 Token，并将其保存为网站存储凭证；管理员密码须与仓库 `ADMIN_PASSWORD` Secret 一致。重复运行会复用匹配的配置。

- 文件按不超过 **20 MiB** 的二进制分片保存到 Static Assets，D1 记录顺序和 SHA-256；无需把文件编码进 JS。
- 单文件最多 1,024 片，默认分片下最多 **20 GiB**；每个 Worker 的资源数量受套餐和配置限制，**不提供无限存储**。
- 支持网页、API、Range 下载与断点提取。大分片处理建议主站使用 Workers Paid，免费套餐的 CPU 时间可能不足。
- 主站必须启用 `global_fetch_strictly_public`，仓库配置模板已包含，已有自定义配置需同步后重新部署。
- 文件清单与私有网关密钥保存在 D1，必须备份完整数据库；仅导出存储配置无法恢复文件。

配置、容量说明和提取脚本用法见 **[Workers 静态资源盘文档](public/workers-assets.md)**。提取脚本也作为 [Release 附件](https://github.com/haczen/cloudflare-wlist/releases/latest) 提供，使用 Node.js 22 运行，支持 `--resume` 和每片 SHA-256 校验。

### 安全与备份

请使用独立强密码，通过 GitHub Actions Secrets 管理部署凭证；`wrangler.jsonc`、`.env*`、私钥、数据库、备份、HAR 和调试日志均不应提交。发布产物只包含明确列出的公开文件。管理员首次登录后密码保存在 D1，后续只改环境变量不会重置已有账号；修改站内密码后，需要同步自动配置工作流使用的 `ADMIN_PASSWORD` Secret。

WList API 密钥与 Cloudflare API Token 是两类凭证；前者用于文件操作，后者用于发布 Worker。请按用途分别保管。完整安全说明、备份范围和私下报告漏洞的入口见 **[SECURITY.md](SECURITY.md)**。

### 移动端客户端

配套的 **[Wlist-app](https://github.com/haczen/Wlist-app)** 是独立的 Android 原生应用（Java · 全代码布局 · 零云端依赖），把手机里的文件直接上传到你的 WList 网盘。会话 Cookie 用 Android Keystore 加密保存，App 不存储账号密码，账号密码登录仅接受 HTTPS。

**功能**：多来源上传（本机 / 相册 / 拍照录像 / 直链 / 微信 QQ 浏览器分享，多选批量 + 前台服务后台续传）、目录浏览与图片/文本/PDF/视频/音频在线预览、聚合盘浏览（分片分布一目了然）、守盘助手（Live2D 形象 · 自动朗读 · 知道日期与当地天气）、Vosk 离线中文语音输入、ZipVoice 零样本音色克隆朗读。

**安装与构建**：

- 安装：从 [Releases](https://github.com/haczen/Wlist-app/releases) 下载 APK 传到手机安装（最低 Android 7.0 / API 24）
- 构建：`./gradlew :app:assembleDebug`（或仓库根目录的 `build-apk.ps1`），产物在 `app/build/outputs/apk/debug/app-debug.apk`
- 可选模型（语音识别 / 音色合成，不打进 APK 以控制体积）：用 `adb push` 推到应用私有目录，详见 app 仓库 README

**连接 WList 站点**：打开 App 填写你的 WList 部署地址（如 `https://wlist.example.com`）→ 登录有上传权限的账号，或选「仅连接公开目录」→ 选上传目录、添加文件、点上传。App 调用的就是 WList 网站同一套登录会话、目录权限、上传 / 浏览 API。

### GitHub 登录(可选)

1. [github.com/settings/developers](https://github.com/settings/developers) 新建 OAuth App，回调填 `https://你的域名/api/auth/github/callback`
2. **本地部署**（`npm run deploy`）：Client ID / Secret 填入 `wrangler.jsonc` 的 `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`
   **CI 部署**（推荐）：改为在仓库 Settings → Secrets and variables → Actions 添加 secrets `_GITHUB_CLIENT_ID` / `_GITHUB_CLIENT_SECRET`（注意 GitHub Actions 禁止 secrets 以 `GITHUB_` 开头——保留前缀，所以必须带前导下划线，CI 里会映射回正确的变量名）。
   CI 每次部署都从 example 模板重新生成 `wrangler.jsonc`，本地文件的修改不会生效，secrets 缺失时这两个 var 会被覆盖为空、GitHub 登录自动禁用
3. 重新部署后生效

### Telegram 集成（可选）

1. @BotFather 建 Bot，拿 Token；先给你的 Bot 发一条 `/start`（拿到自己的 Chat ID）
2. 后台「添加存储」选 **Telegram**，填 Bot Token 与 Chat ID
3. `wrangler.jsonc` 里设置 `TELEGRAM_WEBHOOK_SECRET` 并重新部署，Webhook 自动注册到 `/api/telegram/webhook`

之后直接给 Bot 发文件即可转存传输盘；`/list`、`/link` 随时可用。

### S3 兼容存储配置

后台「添加存储」选 **S3 兼容存储**：

| 字段 | 说明 |
|---|---|
| Endpoint | 不带桶名的服务端点，如 `https://oss-cn-heyuan.aliyuncs.com`、`https://s3.us-east-1.amazonaws.com`、`https://<accountid>.r2.cloudflarestorage.com` |
| Region | 区域 ID。**阿里云 OSS 必须填地域 ID**（如 `cn-heyuan`），填 `oss-cn-heyuan` 或保持默认会报 `SignatureDoesNotMatch` |
| Bucket / Access Key ID / Secret | 对应桶名与 AK/SK |

默认使用 **虚拟托管（Virtual-Hosted）** 访问——桶名作为子域名。AWS S3 / R2 / B2 / 阿里云 OSS / 腾讯 COS 均要求此方式；阿里云 OSS 不支持 path-style，强行使用会返回 `403 SecondLevelDomainForbidden`。

仅在 **MinIO 等未配置泛域名解析的私有存储** 场景下，勾选表单里的 **强制 Path-Style 访问**（等价于在扩展配置 JSON 里写 `{"forcePathStyle": true}`），桶名会改放入 URL 路径。

> Endpoint 无需也不应自带桶名子域名；如已写成 `https://<bucket>.oss-...`，虚拟托管会自动识别并避免重复拼接，但仍建议填裸端点。

## 使用模型

| 角色 | 看到什么 | 能和她聊天吗 |
|---|---|---|
| 访客 | 所有标记「公开」的目录；传输盘还能免登录上传 | ❌ 登录后才可以 |
| 普通用户 | 公开目录 ∪ 管理员分配给 TA 的目录（每个目录可独立开 浏览/下载/上传）；传输盘可删/重命名自己上传的文件 | ✓ 站内模型共 5 次；⚙ 里接入自己的模型即无限 |
| 管理员 | 全部目录 + 存储后端（桶）+ 聚合/TG 专属选项 + 管理面板 | ✓ 无限 |

权限判定只有一条规则：**目录是唯一的大门** —— 桶本身的配置不直接产生任何访问授权，所以「把某个目录公开 / 某个目录只给某人」都是一键操作，立即生效。

## 守盘助手（AI 看板娘）

右下角常驻一只 Live2D 看板娘：会眨眼、待机动作自动播、**每 10~22 秒自己挑个动作玩**（跳舞 / 摇头 / 被捏脸，外加程序化的跳跃 / 摇摆 / Q 弹）、**每 14~28 秒自己说一句话**、视线全程跟随鼠标；点她 = 动作 + 表情 + 台词（还有连招小惊喜），按住可以把她拖到屏幕任意位置。

**管理员接入**（管理面板 → 守盘助手 → AI 对话）：

| 字段 | 说明 |
|---|---|
| API Base URL | OpenAI 兼容端点（DeepSeek / GLM / Kimi / OpenAI / 自建 Ollama / 各类中转），漏了 `/v1` 会自动补试 |
| 模型名 | 点「可用模型」直接拉取清单，**点模型名即切换**（当前模型打勾） |
| API Key | 只存服务端 D1，浏览器全程接触不到 |
| 人设提示词 | 可改（只有管理员可见，普通用户界面不出现） |
| 测试连接 | 真发一条消息验证配置 |
| 形象 | 小滴 / 山药猫 / 小黑狗 / 小饭团（默认）/ 桃濑日和 五选一，点选即存 |

**对话规则**：

- 游客不能聊天（登录是门槛）；管理员无限畅聊
- 普通用户用站内模型共 **5 次**（聊天框下方实时显示剩余次数）
- 聊天窗口 ⚙ 里接入**自己的模型**（填 API 地址和 Key → 「🔍 测试并获取模型」验证连通 → 点选模型保存）→ **无限畅聊**；请求由你的浏览器**直连**你自己的接口（和本地工具同一条路，不经本站服务器），Key 只存在你自己的浏览器里
- 聊天窗口可拖动位置（标题栏）、**四条边 + 四个角自由缩放**（往哪拉往哪长），位置尺寸自动记忆

**上游兼容性**（自动处理，无需配置）：Base URL 漏 `/v1` 自动补试；上游停用 `/chat/completions`（如部分 Codex 类中转）自动降级 `/responses`（Responses API）；网络抖动自动重试。「接入自己的模型」走浏览器直连——部分中转会拒收来自网站服务器的请求（520）但放行用户电脑直连，直连被跨域拦截时自动回退本站转发。

> 模型形象来自 [Live2D](https://www.live2d.com/) 官方免费素材（见文末致谢）。

## 常见问题 FAQ

**Q：守盘助手聊天报「上游网络不通 / 上游返回 4xx」？**
看具体错误：`401` = Key 无效；`404` = 模型名或路径不对（确认以 `/v1` 结尾、模型 id 与中转一致，点「可用模型」看真名）；`403 client_not_allowed` = 该中转仅允许编程客户端（Codex / Claude Code 等），换个通用中转或官方 API；一直超时 = 上游对你所在地区/出口不稳定。管理面板「测试连接」可以一键分型诊断。

**Q：`*.workers.dev` 打不开？**
该域名在部分地区被污染，需代理访问；建议绑定自己的自定义域名。

**Q：聚合盘上传到一半断了怎么办？**
什么都不用做，刷新页面继续——分片进度持久化在浏览器里，已传的分片不会重传。

**Q：怎么升级？**
`git pull && npm install && npm run deploy`（或 CI 部署的直接 push）。数据表变更随首次访问自动迁移，D1 数据不受影响。

## 技术栈

- [React Router v7](https://reactrouter.com/)（SSR + SPA 混合）+ Tailwind CSS v4（三主题 = CSS 色板令牌覆写 + View Transitions 圆形转场）
- Cloudflare Workers + D1（SQLite）+ Workers 静态资源（`public/_headers` 缓存策略）+ Cron Trigger（7 天保留清理）
- 守盘助手：pixi.js + pixi-live2d-display（Cubism 2/4 双代按需加载）+ Canvas 2D 手绘底座（日夜调色板逐帧补间）
- 各存储后端为独立客户端模块（`app/lib/*-client.ts`），统一实现 `listObjects / getObject / putObject / multipart...` 接口，新增一种存储只需实现一个客户端并在工厂注册

```
app/
├── lib/
│   ├── s3-client.ts        # S3 兼容（R2/B2/OSS/COS/MinIO）
│   ├── webdav-client.ts    # WebDAV
│   ├── onedrive-client.ts / gdrive-client.ts / baiduyun-client.ts / alicloud-client.ts
│   ├── telegram-client.ts / telegram-bot.ts   # TG 存储盘 + Bot webhook
│   ├── workers-assets-client.ts / workers-assets-gateway.ts   # 静态资源盘与私有分片读取
│   ├── api-keys.ts / api-path.ts   # API 密钥与路径编码
│   ├── client-factory.ts   # 按配置实例化客户端
│   ├── folders.ts          # 虚拟目录树 + 权限解析
│   ├── pool.ts             # 聚合盘：分片规划 / 清单 / 7 天保留清理
│   ├── upload-manager.ts   # 上传引擎：并发 / 续传 / 刷新恢复
│   ├── pet.ts              # 守盘助手配置层（形象 / AI / BYOK）
│   ├── users.ts / auth.ts / password.ts   # 用户与会话
│   └── shares.ts / audit.ts
├── routes/                 # 页面与 API（home / share / api.* / api.telegram）
└── components/
    ├── Live2DHome.tsx      # 守盘助手（模型加载 / 程序化动作 / 聊天窗）
    ├── PetStand.tsx        # Canvas 底座（坐垫 / 宠物小窝，日夜补间）
    ├── FilePreview.tsx     # 全类型预览（嗅探 / ZIP 快开 / Range）
    └── ...                 # 对话框、管理面板、上传任务面板
```

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md) 和 [Releases](https://github.com/haczen/cloudflare-wlist/releases)。当前版本为 **v1.4.0**；发布说明包含功能、修复、升级步骤及已知限制。

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=haczen/cloudflare-wlist&type=Date)](https://star-history.com/#haczen/cloudflare-wlist&Date)

## 开源许可

MIT

## 致谢

- 看板娘形象来自 [Live2D](https://www.live2d.com/) 官方示例模型（しずく / とろろ・ひじき / ライス / ひより），依据 [Live2D 免费素材许可协议](https://www.live2d.com/eula/live2d-open-software-license-agreement.html) 使用，© Live2D Inc.
- Live2D 渲染基于 [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display)（MIT）
