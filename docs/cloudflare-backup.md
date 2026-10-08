# Bok Cloudflare R2 备份

Bok 直接通过 R2 的 S3 API 备份到私有 Bucket，无需部署 Worker。本地文件夹和 R2 是
独立的备份位置，可以单独使用，也可以同时配置。每次备份会尝试所有已配置的位置，
使用相同的数据快照；一处失败不阻止另一处完成，成功与失败状态分别保存。

## 配置 R2

1. 创建私有 R2 Bucket。
2. 创建仅授权该 Bucket 的对象读写凭据，保存 Access Key ID 和 Secret Access Key。
3. 打开 Bok 设置的“R2 备份”，填写 R2 Endpoint、Bucket、Access Key ID 和
   Secret Access Key。Endpoint 使用 R2 提供的 S3 API HTTPS 地址，不包含 Bucket 路径。
4. 保存配置并允许 Bok 访问该地址。保存后会立即尝试备份。
5. 可以使用“测试连接”检查连接权限；完整备份是否成功以“最近完整备份”和错误提示为准。
   “立即备份”会尝试所有已配置的位置，即使本地文件夹缺失或权限被拒绝，也会继续尝试 R2。

旧版本的 Worker URL、访问令牌与状态保留在当前 Chrome 资料中，但不再用于备份。
它们无法转换为 R2 凭据，需要重新填写上述四项。清除 R2 配置不会删除 Bucket 内的文件。
R2 使用独立且仅保存在本机的安装认领标识，本地名称重新绑定不会改变此标识。
R2 的机器名称被其他安装占用时会停止写入，请更换机器名称；本地名称重新绑定不会接管 R2。

## 备份范围

R2 和本地文件夹使用相同的备份范围与相对路径：

```text
devices/<机器名>/
  device.json
  bok-saved-pages.json
  bok-settings.json
  history/<本机周包>.zip
shared/
  bok-bookmarks.json
  bok-reading-list.json
  bok-bookmark-archive.json
  history/<共享周包>.zip
```

所有有效的保存网页、好文收藏、书签归档，以及 Chrome 书签栏和当前设置均按原有规则备份。
每个自然周生成本机与共享周包，按当前机器和认领代次各保留最近 10 份。写入后读取校验，
所需文件全部成功后才更新该位置的完整备份成功时间。详情见
[备份格式与执行规则](./bookmark-backup.md)。

R2 备份不提供实时同步、自动合并或 Bok 内的云端恢复。需要恢复时，先从 R2 下载文件，
再使用 Bok 当前支持的对应 JSON 导入入口。

## 凭据与失败边界

- R2 Endpoint、Bucket 和凭据以明文保存在当前 Chrome 资料的 `browser.storage.local`，
  不进入 `bok-settings.json`、每周 ZIP 或其他备份文件。
- `bok-settings.json` 仍可能包含书签整理 AI 的明文 API Key；使用 R2 时该文件也会写入
  私有 Bucket。备份范围没有因改用 R2 而缩减。
- R2 配置变化或清除时，Bok 会按其他功能是否仍使用该地址来释放可选站点权限。
- 本地和 R2 的成功日期、周包状态、最近尝试及错误独立记录。失败的位置在后续备份触发时
  继续重试；已经成功的位置保留其成功状态。
- 连接测试不代表完整备份完成。任一已配置位置失败时，本次整体结果会提示失败，同时保留
  另一位置已完成的结果。
