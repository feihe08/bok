# Bok Cloudflare 备份

Bok 可以在本地备份成功后，把同一组已校验文件镜像到私有 Cloudflare R2 Bucket。
Cloudflare 镜像是可选的第二份副本；本地备份仍是主备份，远端失败不会把已完成的本地
备份标记为失败。

## 部署 Worker

1. 在 Cloudflare R2 创建名为 `bok-backups` 的 Standard Bucket；使用其他名称时同步修改
   `workers/bok-cloud-backup/wrangler.jsonc` 中的 `bucket_name`。
2. 生成至少 32 个字符的随机访问令牌，例如 `openssl rand -hex 32`。
3. 在 `workers/bok-cloud-backup/` 中运行：

   ```sh
   npx wrangler secret put BACKUP_TOKEN
   npx wrangler deploy
   ```

   第一步粘贴刚生成的令牌。令牌只进入 Cloudflare Worker Secret，不要写入仓库或
   `wrangler.jsonc`。
4. 在 Bok 设置的“Cloudflare 镜像”中填写 Worker URL 和同一个访问令牌，保存后测试连接。

Worker 通过 R2 binding 写入 Bucket；Bok 不需要、也不保存 R2 Access Key。Worker 只接受
Bok 当前备份目录中的固定文件路径，每次上传校验 SHA-256 和文件长度。每个机器名称与认领
代次的本机、共享周包分别保留最近 10 份。

## 镜像范围

每次镜像包括以下文件：

```text
devices/<机器名>/
  device.json
  bok-saved-pages.json
  bok-settings.json
  history/<最近的本机周包>.zip
shared/
  bok-bookmarks.json
  bok-reading-list.json
  bok-bookmark-archive.json
  history/<最近的共享周包>.zip
```

Cloudflare 镜像不提供实时同步、自动合并或 Bok 内的云端恢复。需要恢复时，先从 R2 下载
文件，再使用 Bok 当前支持的对应 JSON 导入入口。

## 凭据与失败边界

- Worker URL 和访问令牌以明文保存在当前 Chrome 资料的 `browser.storage.local`，不会进入
  `bok-settings.json`、每周 ZIP 或 Cloudflare 镜像。
- `bok-settings.json` 仍可能包含书签整理 AI 的明文 API Key；启用镜像即表示该文件也会写入
  私有 R2 Bucket。
- Worker URL 变化或关闭镜像时，Bok 会移除原地址的可选站点权限。
- Cloudflare 失败状态独立保存，并在后续本地备份触发时重试；它不覆盖本地备份的成功状态。
