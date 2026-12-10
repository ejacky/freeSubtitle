# 缓存机制交接文档

适用版本：0.4.0

这篇文档只回答一个问题：

> 播放视频时，字幕到底从哪里来？两个 IndexedDB 分别负责什么？

## 1. 五分钟心智模型

freeSubtitle 有两层缓存：

```text
音频
  → ASR 原文
  → DB1：这个视频、这个时间点有没有字幕？
  → DB2：这句话以前翻译过没有？
  → 显示中文
```

一句话：

```text
DB1 决定“这个视频这个时刻显示什么”
DB2 决定“这句原文以前翻译成什么”
```

- **DB1 是主缓存**：决定第二遍能不能直接播放。
- **DB2 是辅助缓存**：只加速翻译，不负责时间轴。

DB1 的 cue 不会拿自己的 id 去查 DB2。
只有实时链路产生新原文时，才用**原文文本**查 DB2。

## 2. 两个数据库

### DB1：视频轨道缓存

```text
数据库：freeSubtitleTracks
版本：1
Store：tracks
KeyPath：mediaKey
```

记录：`TrackRecord`

```ts
{
  version: 2,
  asrProfile: 'realtime-v1',
  timelineVersion: 2,
  mediaKey: string,
  pageUrl: string,
  title: string,
  duration: number,
  sourceLang: 'ja',
  targetLang: 'zh-CN',
  cues: TrackCue[],
  processedChunks: number[],
  status: 'partial' | 'complete',
  promptVersion: number,
  providerModel?: string,
  createdAt: number,
  updatedAt: number
}
```

字幕：`TrackCue`

```ts
{
  id: string,          // live-<seq>
  start: number,       // 视频时间轴，秒
  end: number,         // 视频时间轴，秒
  src: string,         // 日语原文
  zh: string,          // 简体中文
  status: 'pending' | 'ok' | 'failed' | 'source'
}
```

限制：

- 最多 **50 条 TrackRecord**；
- 无 TTL；
- prunes 按 `updatedAt` 删除最旧，但已被节流；
- 单条视频没有 duration/cue/字节硬上限；
- `processedChunks` 当前基本未使用；
- 写入经过 TrackWriter：内存 dirty + 约 800ms 合并写；
- 正常 stop 会 flush；SW 被强杀时最后约 1 秒 cue 可能未落盘；
- promptVersion/asrProfile/timelineVersion 不匹配的旧记录会被忽略；providerModel 仅记录用量，不再参与匹配（翻译自动选择）；
- 旧 version 1 轨道直接忽略。

### DB2：文本翻译缓存

```text
数据库：freeSubtitle
版本：2
Store：translations
KeyPath：key
```

记录：`CacheRecord`

```ts
{
  key: string,         // sha256
  zh: string,
  provider?: string,
  createdAt: number,
  lastAccessAt: number,
  hits: number,
  promptVersion: number
}
```

限制：

- 最多 **20000 条**；
- TTL 按 `createdAt`，默认 30 天；
- 超过 maxEntries 时按 `lastAccessAt` 最旧淘汰；
- 每 200 次写入执行一次 prune；
- 命中只累计内存 touch，每 5 秒/批量写回；
- prune 前会 flush touch；
- DB version 2，新增 `createdAt`/`lastAccessAt` 索引。

## 3. DB1 的 mediaKey

DB1 用 `mediaKey` 区分视频：

```text
sha256(
  "v2|" +
  topPageUrl +
  "|" + frameUrl +
  "|" + videoIndex +
  "|" + duration（0.1s） +
  "|" + normalizedSrc
)
```

含义：

- `topPageUrl`：顶层页面，避免不同页面嵌入同一播放器时串轨；
- `frameUrl`：iframe 页面；
- `videoIndex`：页面中第几个可见 video；
- `duration`：视频时长；
- `normalizedSrc`：去掉 query/hash；blob/data 只保留 scheme。

注意：

```text
50 条 TrackRecord ≠ 严格 50 部影片
```

同一影片可能因为：

- 顶层页面不同；
- iframe/播放器不同；
- videoIndex 变化；
- duration 变化；
- 源地址变体；

占用多条 TrackRecord。

## 4. start/end 是什么意思

`start/end` 是**视频时间轴**，不是音频时间，也不是系统时间。

```text
start = captureStartVideoTime + t0
end   = captureStartVideoTime + t1
```

- `captureStartVideoTime`：开始抓音频 / seek / capture 恢复后视频的 `currentTime`；`0` 是合法值，`-1` 表示尚未锚定；
- `t0`：VAD 段相对本次 capture 起点的开始；
- `t1`：VAD 段相对 capture 起点的结束。

例子：

```text
视频 currentTime = 80.0s
t0 = 3.2s
t1 = 5.6s
```

得到：

```text
start = 83.2s
end   = 85.6s
```

视频播放到 83.2–85.6 秒时显示该 cue。

`t0` 包含 pre-roll，`t1` 包含检测停顿的尾部静音。
所以 `start/end` 是**字幕显示窗口**，不是精确语音边界。

seek 后：

```text
captureStartVideoTime = 新 currentTime
generation++
VAD reset
```

新 VAD 段的 `t0/t1` 从新的 capture 起点重新计算。

## 5. DB1 如何读取

### Popup 查找缓存

```text
probe video
→ mediaKeyFor(video)
→ getTrack(mediaKey)
→ summary(track)
```

`TrackSummary`：

```ts
{
  found,
  mediaKey,
  duration,
  cues,
  progress,
  usable,
  status,
  updatedAt
}
```

Popup 根据：

- 无缓存 → 开始实时；
- partial → 实时 + 已有缓存；
- complete → 直接缓存播放。

### 播放时

```text
track.cues
→ overlay.loadTrack(cues)
→ findCue(video.currentTime)
```

`findCue` 使用 `start/end` 做二分/前后检查。

当前位置有 cue 就显示；没有就等待 live 或显示缺口。

## 6. DB2 的 key 如何构造

代码：

```ts
makeCacheKey({
  version: PROMPT_VERSION, // 当前为 1
  provider: 'auto', // 翻译自动选择；具体 provider 记在缓存值里
  targetLang: 'zh-CN',
  source: text,
  context: [],
})
```

实际拼串：

```text
`v${version}\u241f${provider}\u241f${targetLang}\u241f${source}\u241f${context}\u241f${glossary}`
```

当前实时调用传入：

```ts
translateText(deduped, [])
```

因此实际 key 的构成是：

```text
v1␟auto␟zh-CN␟<规范化后的 ASR 原文>␟␟
```

然后：

```text
sha256
```

注意：

- 不含 mediaKey；
- 不含 cue.id；
- 不含 start/end；
- 不含视频标题；
- provider 段固定为 `auto`（翻译自动选择；切换 provider 不会让缓存失效）；
- 不含 model；
- `context` 当前为空；
- `glossary` 当前为空。

所以 DB2 按“句子”跨视频复用。

## 7. 实时写入流程

```text
VAD 段
  → ASR 原文
  → 写 DB1 pending cue
  → 查 DB2
      命中 → 直接拿中文
      未命中 → 调自动选择的翻译 provider（DeepL → OpenCode）→ 写 DB2
  → patch DB1 的中文/status
  → overlay 更新
```

### 步骤示例

```text
captureStartVideoTime = 80.0
t0 = 3.2
t1 = 5.6
ASR = "こんにちは"
```

写 DB1 pending：

```ts
{
  id: "live-12",
  start: 83.2,
  end: 85.6,
  src: "こんにちは",
  zh: "",
  status: "pending"
}
```

查 DB2：

```ts
key = sha256("v1␟zh-CN␟こんにちは␟␟")
```

命中：

```ts
{
  key,
  zh: "你好",
  provider: "opencode-deepseek" | "deepl",
  createdAt: ...,
  hits: 3
}
```

然后 patch DB1：

```ts
{
  id: "live-12",
  start: 83.2,
  end: 85.6,
  src: "こんにちは",
  zh: "你好",
  status: "ok"
}
```

未命中：

```text
当前翻译 provider
→ parse/validate
→ 写 DB2
→ patch DB1
```

## 8. 第二遍播放

### complete

```text
读 DB1
→ 按 currentTime 显示 cue
→ 不 ASR
→ 不查 DB2
→ 不调用翻译
```

### partial，当前位置有 cue

```text
DB1 cue 立即显示
```

如果被 `cachedCovers` 判定覆盖（`status` 为 `ok`、`zh` 非空且重叠 ≥60%），不 ASR，也不查 DB2；无时间轴的 `untimed` 段不参与该判断。

### partial，当前位置无 cue

```text
ASR 原文
→ 查 DB2
→ 命中直接中文
→ 未命中调 API
→ 写 DB2
→ patch DB1
```

## 9. 两层缓存是否有强一致

没有。

- DB1 与 DB2 不是同一事务；
- DB2 命中只省翻译，仍必须写 DB1；
- DB2 写失败：DB1 仍可能有中文；
- DB1 写失败：DB2 仍可能复用文本；
- 两边都是 best-effort，失败不阻断播放。

播放以 DB1 为准。

## 10. 清理和失效

| 操作 | DB1 | DB2 |
|---|---|---|
| 设置页“清空字幕缓存” | 清空 | 清空 |
| `track.clear` | 清空指定/全部轨道 | 不动 |
| 超过 50 条轨道 | 删最旧 | 不动 |
| DB2 TTL 过期 | 不动 | 删除 |
| DB2 超过 20000 条 | 不动 | 按 createdAt 淘汰 |
| `settings.cache.enabled=false` | 不影响 | 不读不写 |
| `PROMPT_VERSION` 变化 | 旧 cue 保留 | 新 key，旧记录不命中 |
| mediaKey 变化 | 新 track | 旧文本缓存仍可能命中 |

特别注意：

- 关闭 `cache.enabled` 只关闭 DB2；
- DB1 仍会写，第二遍仍可缓存播放；
- 修改 prompt 版本后，DB2 会重新请求，但 complete DB1 仍可能保留旧译文；
- 要彻底重译，需要清 DB1。

## 11. 常见误解

### “DB1 会拿 cue 去 DB2 查”

不会。
DB2 只在实时翻译时按 ASR 原文查。

### “DB2 命中就能播放”

不能。
DB2 没有时间轴，必须写进 DB1 才能显示。

### “complete 就是中文 100%”

不是。
`complete` 表示播放到结尾，不表示每个时间点都有中文。

### “清空文本缓存会清视频缓存”

不会。
设置页“清空字幕缓存”才同时清两边；`track.clear` 只清 DB1。

### “50 条就是 50 部影片”

不是。
是 50 个 mediaKey 身份，同一影片可能有多个身份。

## 12. 已知限制

- DB1 每次 cue 更新都重写整条 TrackRecord；
- prune 由 TrackWriter 在 flush 后按累计次数/时间触发（约每 20 次或 60 s），`saveTrack` 本身不 prune；
- prune 使用 `getAll()`，长视频下写放大明显；
- DB1 没有按字节/时长淘汰；
- DB2 的 `hits` 不参与淘汰；
- DB2 prune 的 TTL 参数硬编码为 30，不跟 `settings.cache.ttlDays`；
- DB1 complete 后 prompt/model 变化不会自动重译；
- DB1 cue 为 `ok` 但 `zh` 为空时，`cachedCovers` 可能跳过 ASR（潜在一致性缺口）。

## 13. 排查

DevTools → Application → IndexedDB：

```text
freeSubtitleTracks / tracks
freeSubtitle / translations
```

查看：

- track 的 `mediaKey`、`duration`、`cues`、`status`；
- cue 的 `start/end/src/zh/status`；
- DB2 的 `key/zh/provider/createdAt/hits`。

查看配额：

```js
navigator.storage.estimate().then(console.log)
```

诊断页可看：

- 当前 mediaKey；
- track status/cues/coverage；
- 当前字幕来源；
- DB2 是否被使用只能看翻译延迟/provider 日志，诊断页不直接显示 DB2 记录。

## 补全队列（backlog）

实时链路来不及识别/翻译的内容会进入独立 DB `freeSubtitleBacklog`（v1）：

- `segments`：未识别的音频段（`wav` + 视频时间窗 + 身份字段），最多 40 段（约 10 MB），7 天 TTL；
- `translations`：待重译的 cue（`text` + 时间窗 + 退避字段），最多 200 条；
- 预算淘汰最旧项时，被淘汰的区间写入 `TrackRecord.gaps`，补全后移除；
- `TrackRecord.endedAt` 持久化「播到结尾」，后台补全可在会话结束后把轨道置为 `complete`；
- `cache.clear` / `track.clear` 会一并清空对应 backlog。
