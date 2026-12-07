# WList API 使用说明

WList 的 API 使用与网站相同的目录、权限和存储后端。除公开接口外，请通过 HTTPS 发送 API 密钥；密钥只在创建时显示一次，服务器仅保存哈希。

## 认证

点击网站侧边栏的「API 管理」，或直接访问 `/settings/api`，登录后即可创建密钥、设置有效期、撤销密钥并查看调用示例。每个账号最多创建 20 个密钥；登录用户密钥只拥有该账号已获授权的目录权限，管理员密钥拥有管理员权限。

所有需要登录的接口均可使用：

```http
Authorization: Bearer wlist_你的密钥
```

也可以在登录网站的同一浏览器中使用网站登录会话。不要把密钥写进公开网页、客户端应用或代码仓库。

下面用 `https://wlist.example.com` 表示你的 WList 站点，`wlist_你的密钥` 表示 API 密钥。

## 浏览与下载

列出当前账号可见的虚拟目录：

```bash
curl -H 'Authorization: Bearer wlist_你的密钥' \
  'https://wlist.example.com/api/folders'
```

列出存储桶中某个目录的文件。将目录路径逐段 URL 编码；空路径表示桶根目录。

```bash
curl -H 'Authorization: Bearer wlist_你的密钥' \
  'https://wlist.example.com/api/files/7/photos/?action=list'
```

下载文件，文件内容以流的形式返回；支持 HTTP `Range` 断点/分段读取：

```bash
curl -L -H 'Authorization: Bearer wlist_你的密钥' \
  'https://wlist.example.com/api/files/7/photos/image.jpg?action=download' \
  -o image.jpg
```

获取文件信息：`GET /api/files/{storageId}/{path}?action=info`。请求 `GET /api/storages` 可查看当前账号有权访问的存储桶。

## 上传

上传普通文件时，将文件路径放入 URL，并通过 `PUT` 发送原始文件内容。目录须有上传权限；示例适用于较小文件。

```bash
curl -X PUT \
  -H 'Authorization: Bearer wlist_你的密钥' \
  -H 'Content-Type: application/octet-stream' \
  --data-binary @report.zip \
  'https://wlist.example.com/api/files/7/backups/report.zip'
```

大文件使用分块上传，避免将整个文件交给 Worker 缓冲。对目标文件路径依次调用：

1. `POST /api/files/{storageId}/{path}?action=multipart-init`，JSON 请求体 `{ "size": 104857600, "contentType": "application/octet-stream" }`，取得 `uploadId`。
2. `POST /api/files/{storageId}/{path}?action=multipart-urls`，JSON 请求体 `{ "uploadId": "…", "partNumbers": [1, 2] }`，取得可用的直传 URL。不能直传的分片可发至同路径的 `PUT ?action=multipart-upload&uploadId=…&partNumber=1`。
3. 上传所有分片后调用 `POST /api/files/{storageId}/{path}?action=multipart-complete`，请求体 `{ "uploadId": "…", "parts": [{ "partNumber": 1, "etag": "…" }] }`。发生错误时可用 `POST ?action=multipart-abort` 并提交 `{ "uploadId": "…" }` 取消上传。

目录路径必须属于账号可上传的目录。分块上传受所用存储后端及其配置限制。

Workers 静态资源盘直接 PUT 和每个分片最多 20 MiB；初始化分片时必须同时提交真实 `size` 与 `chunkSize`（不超过 `20971520`），同一存储的分片依次上传。`GET /api/files/{storageId}/{path}?action=manifest` 提供分片 SHA-256 清单，供提取脚本验证。空文件可直接 PUT 空请求体，或以 `size: 0` 初始化后用空 `parts` 完成。配置与提取步骤参见 [Workers 静态资源盘](./workers-assets.md)。

## 文件操作

| 操作 | 请求 |
| --- | --- |
| 列出当前账号可见的虚拟目录树 | `GET /api/folders` |
| 在可上传的父目录中新建子目录 | `POST /api/folders`，JSON `{ "name": "新目录", "parentId": 12 }` |
| 管理员创建顶层目录 | `POST /api/folders`，JSON `{ "name": "新目录", "storageId": 7 }` |
| 管理员更新目录信息 | `PUT /api/folders`，JSON 包含 `id` 和要更新的字段 |
| 管理员删除目录及其中的内容 | `DELETE /api/folders?id={folderId}` |
| 重命名 | `POST /api/files/{storageId}/{path}?action=rename`，JSON `{ "newName": "新名称" }` |
| 移动 | `POST /api/files/{storageId}/{path}?action=move`，JSON `{ "destPath": "目标目录" }` |
| 删除文件 | `DELETE /api/files/{storageId}/{path}` |
| 递归删除目录 | `DELETE /api/files/{storageId}/{path}?action=rmdir` |

普通目录上传与分块上传按目录上传权限授权；普通存储的重命名、移动、删除及目录管理操作沿用管理员权限。API 密钥不会绕过网站的授权检查。

## 聚合盘

聚合盘支持分布式分片、断点下载和 `Range`。列出目录文件：`GET /api/pool?folderId={folderId}`。下载聚合文件：`GET /api/pool/{fileId}?download=1`。

上传聚合盘文件时，先调用 `POST /api/pool?action=init`（JSON：`{ "folderId": 3, "name": "archive.zip", "size": 524288000, "contentType": "application/zip" }`）。按返回的 `file.chunks` 中各分片 `i`、`start`、`size` 读取文件片段，对每片调用 `POST /api/pool?action=chunk-url`（JSON：`{ "fileId": "…", "index": 0 }`）取得直传 URL，将相应片段以 `PUT` 上传到 URL，然后调用 `POST /api/pool?action=complete`（JSON：`{ "fileId": "…" }`）。在线新建小文本可调用 `POST /api/pool?action=text`，JSON 请求体示例：`{ "folderId": 3, "name": "notes.txt", "content": "你好", "contentType": "text/plain" }`。

## 其他接口

- API 密钥：`GET /api/keys` 列出元信息；`POST /api/keys` 创建（JSON：`{ "name": "备份脚本", "expiresAt": "2027-01-01T00:00:00.000Z" }`；`expiresAt` 可省略）；`DELETE /api/keys?id={id}` 撤销。密钥只会在创建响应中返回一次。
- 个人资料：`GET /api/me`；`PUT /api/me` 更新资料。
- 分享、用户管理、审计及存储管理：`/api/shares`、`/api/users`、`/api/audit`、`/api/storages`；按网站现有角色权限使用。

需要在浏览器中从其他域名直接调用时，请在自己的服务端转发请求；不要公开 API 密钥。WList 不对任意来源开放跨域认证。
