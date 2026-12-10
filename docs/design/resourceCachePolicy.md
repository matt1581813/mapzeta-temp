# 通用资源缓存策略（createCachePolicy）

状态：首版已实现，类型检查、构建和单元测试通过；浏览器冷/热验收待运行。日期：2026-11-06。

## 1. 目标

把原来只服务影像的 `persistentCache` 换成通用的“缓存策略”：应用先显式创建策略，再把策略句柄交给任何需要缓存的资源（影像、模型，以及后续的地形、矢量、3D Tiles）。一个策略拥有它名下的全部缓存数据，可整体失效、清空和统计。

## 2. 公开接口

```ts
const viewer = new Viewer(container, {
  resourceCache: {
    applicationId: "city-app", partitionId: "public",
    enabled: true,                 // 本次启动是否启用；省略即关闭
    ttlMs: 86_400_000,             // 默认 1 天
    maxBytes: 1 << 30,             // 默认 1 GiB
    maxEntries: 65_536,
    maxEntryBytes: 32 << 20,       // 单条上限，默认 32 MiB
    categories: { imagery: { maxBytes: 256 << 20 } }, // 可选分类上限
  },
});
const cache = viewer.scene.resourceCache;
const esri = await cache.createCachePolicy({
  id: "esri-world", category: "imagery", authPartition: "public", contentRevision: "2026-11",
  ttlMs: 7 * 86_400_000,
  key: { ignoreQuery: ["access_token", "_t"], headers: [] },
});
await viewer.scene.imageryLayers.add({ source: { type: "url-template", url, cache: esri } });
await viewer.scene.models.add({ url: modelUrl, cache: buildings, cacheKey: "tower-v3" });

await cache.invalidate(esri);          // 失效该策略全部数据，并刷新正在使用它的图层
await cache.clear(esri);               // 只物理清空，不触发刷新
await cache.getStats(esri);            // 该策略的条目、字节和命中计数
await cache.configurePolicy(esri, { enabled: false });
await cache.checkForUpdates(esri, "2026-12");
```

未配置分区时，除 `createCachePolicy` 外的控制调用会拒绝；`checkForUpdates` 与句柄记住的上次版本比较，changed 后更新该版本。

| 参数 | 说明 |
| --- | --- |
| id | 策略标识，同一 Viewer 内只能创建一次；只跨线程传 id |
| category | imagery / terrain / vector / tileset / model，决定提交时机和分类容量 |
| authPartition | 权限分区。相同 id 不能换权限分区；不放原始凭证 |
| contentRevision | 应用内容版本。与上次启动不同时，旧数据整体失效 |
| enabled / ttlMs | 策略级开关和有效期；省略时启用并继承全局有效期，均以本次启动代码为准 |
| key.ignoreQuery | 计算缓存键时去掉的查询参数（如 token、时间戳）；实际请求不变 |
| key.headers | 参与缓存键的请求头名；未声明的头不影响缓存键 |
| 资源上的 cache | 策略句柄。主线程只接受句柄，Worker 只收到 id |
| 资源上的 cacheKey | 可选，替代根资源 URL 作为缓存键；目前用于模型 |
| 资源上的 httpCache | 原来的浏览器 HTTP 缓存模式（RequestCache），原字段名 cache 让给策略 |

## 3. 开关与优先级

- 省略 `resourceCache`：不打开任何数据库。`createCachePolicy` 仍返回句柄，资源照常走网络，便于应用代码不分支。
- 配置了 `resourceCache`：每次启动都用代码给的完整全局参数覆盖上次存储的设置；`enabled` 省略即关闭。已存数据保留。
- 全局关闭时：不读写任何缓存条目，资源直接走网络；分区数据库只在启动时打开并登记策略。
- 全局开关和全局容量高于策略设置；策略只能在全局开启时生效。

## 4. 缓存键

缓存键 = SHA-256(策略 id, 规范化 URL 或 cacheKey, 声明的请求头值)。

规范化 URL：去掉 `#` 片段，删除 `ignoreQuery` 中的参数，其余参数按名称排序。同一 URL 在不同策略下是两份独立数据，不跨策略共享。

## 5. 容量与写入

所有资源写入 IndexedDB 时都保留交给缓存层的字节，缓存层不额外压缩。通过 HTTP 加载时，保存浏览器解开 `Content-Encoding` 后返回的响应体。例如，模型中的量化数据和 meshopt 块、影像中的 PNG 或 JPEG 数据都保留原有编码。命中缓存后，资源加载器可直接读取这些字节。

- 单条超过 `maxEntryBytes` 不写入；超过全局或分类上限时先淘汰过期条目，再按最近最少使用淘汰。分类上限只在本分类内部淘汰。
- 写入时机：影像在 GPU 上传成功后接受；模型在整个资源（含外部 buffer）准备成功后一次性接受，失败时全部放弃。地形、矢量、3D Tiles 接入时按“解析成功后接受”实现。
- 服务器返回 `no-store` 或带 `Vary` 的响应不存储（沿用原规则）。

## 6. 首版不包含

POST 请求、按字节范围读取的格式（PMTiles、COPC）、跨策略共享数据、自动申请持久存储（`navigator.storage.persist`）、描述文件（tileset.json 等）的启动重验证（随 3D Tiles 接入时做）。

## 7. 迁移

- `source.persistentCache` 删除，改为 `source.cache: policy`；原 `source.cache` 改名 `source.httpCache`，模型同理。无兼容层。
- `resourceCache.policy` 嵌套字段删除，改为平铺字段。
- `configureSource(sourceId)` 改为 `configurePolicy(policy)`；`invalidate/clear/getStats/checkForUpdates` 改为接收策略句柄。
- Scene 协议 24→25；资源协议 10→11。

## 8. 归属

| 线程 | 负责 |
| --- | --- |
| 主线程 | 读取配置、创建并冻结策略句柄、把句柄换成 id |
| Scene Worker | 策略登记表、按 id 给资源分配字节绑定、失效后通知使用者、决定何时接受字节 |
| Resource Worker | 缓存键计算、HTTP 新鲜度、IndexedDB 读写、容量淘汰、统计 |

## 9. 验证

单元测试覆盖：配置读取默认值与非法值、策略定义读取、句柄换 id、协议往返、缓存键规范化。浏览器验收沿用 `tests/browser/imageryPersistentCache` 的冷/热两次加载，经用户同意后各跑一次。


## MZTT 模型和数据块的持久化键

启用缓存后，Resource Worker 在模型首包第一次进入索引缓存时登记模型路径。首次登记从数据源 ID、规范化后的绝对 URL 和格式版本信息（含首包长度）派生 SHA-256 模型 ID。后续打开同一模型直接读取登记结果。更新同地址的模型内容时，发布端应更新缓存策略的 `contentRevision`，使旧数据失效。

标准 MZTT 包每个模型登记一个网络路径。根包使用 `root`，路由目录使用 `catalog`，细节目录使用 `index/<行号>`，几何使用 `geometry/<几何编号>/<页号>/<分块类型>`。分块类型区分元数据与几何合读、单独元数据和单独几何。新条目的主键由模型 ID 和上述块号组成，元数据与 Blob 使用同一个键。使用自定义路由目录时，按父模型和该目录地址分别登记，避免替代路由复用错误的几何数据。

原 UUID 缓存仍可读取。已有旧路径的源在新键未命中时尝试旧键，旧数据过期后按新键写入。依赖请求头、未忽略查询参数或凭据的私有地址沿用原隔离路径。模型 ID 只在注册时用于寻址，块内容无需计算哈希。

### 缓存块失效与旧库升级

IndexedDB v4 保留 v2/v3 的路径、Blob、元数据和容量统计。旧的数字失效代数作为各数据源的初始值，后续按数据源和块键分别推进。指定块失效会在同一事务内按主键删除所属数据并更新已有容量统计；整源清理使用来源索引。旧程序显式请求 v3 时无法打开已升级到 v4 的同名库。

从旧 UUID 回退读取时，地址与数据取自同一个只读事务。读取之后，旧 UUID 和新块键中的任何一个失效，交付和延迟写入都要使用更新后的数据。带已知长度的模型块即使仍在有效期内，也只有在缓存长度与本次目录描述一致时才命中。
