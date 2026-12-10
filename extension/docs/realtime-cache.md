# 实时与缓存设计

适用版本：0.4.0

本文说明 freeSubtitle 如何从当前播放位置抓音频、何时走实时、何时读缓存，以及字幕时间轴如何匹配。产品行为见 [product.md](product.md)。

## 1. 两个概念

| 概念 | 含义 | 存储 |
|---|---|---|
| 实时字幕 | 当前播放位置抓取音频，VAD→ASR→翻译后显示 | 内存 LiveLine + TrackStore 增量写 |
| 视频字幕缓存 | 某视频的时间轴 cue 集合 | IndexedDB `freeSubtitleTracks` |
| 文本翻译缓存 | 同一句原文的翻译结果 | IndexedDB/缓存模块 |

视频缓存和文本翻译缓存是两层独立缓存；第二遍 complete 播放不会调用 ASR/翻译，也不依赖文本缓存。

## 2. 启动路由

Popup 先 `track.lookup`，按 `TrackSummary.status` 决定 intent：

| 缓存状态 | Popup 动作 | intent | 是否抓音频 |
|---|---|---|---|
| 无缓存 | 开始翻译 | `live` | 是 |
| partial | 开始翻译（已有缓存直接显示） | `live` | 是，只补未覆盖窗口 |
| complete | 播放中文字幕 | `cached` | 否 |

启动规则：

1. 不修改 `video.currentTime`；
2. 不 seek 0；
3. 如果视频暂停，只对当前位置 `play()`；
4. cached 先加载 TrackRecord，再发给 content；
5. live 先加载已有 TrackRecord，再启动 capture。

## 3. 第一遍实时

```text
video.currentTime
  │
  ├─ tabCapture 当前标签页音频
  │     │
  │     └─ offscreen：16 kHz PCM → VAD → WAV → base64
  │
  ├─ Groq Whisper（日语）
  │     └─ 翻译完成后中文上屏（原文不再单独上屏）
  │
├─ 翻译自动链：DeepL 优先 → OpenCode Go 回落（日语→中文）
  │     └─ 同一 id 更新中文（实时）
  │
  └─ TrackStore：写 pending cue，翻译完成 patch
```

时间映射：

```text
cue.start = captureStartVideoTime + segment.t0
cue.end   = captureStartVideoTime + segment.t1
```

`captureStartVideoTime` 在启动（音频时钟启动前的首个真实视频）/ seek / capture 恢复后建立，或由首段自愈 `currentTime - t1` 建立；音频时钟启动后不再用迟到的 `video.currentTime` 建锚。`0` 是合法锚点，`-1` 表示未锚定；`t0/t1` 是 VAD 段相对本次 capture 起点的时间。每次 capture 恢复（pause → resume）会递增 epoch，旧 epoch 段会被丢弃。没有可用时间轴的会话（content 选不中 video 的 fallback、快捷键启动且未找到视频、视频在捕获开始后才重开导致自愈为负）按 0 起算，只做实时显示，这些 cue 不写 TrackStore（诊断页 `untimed=是`）。

### 显示顺序

1. ASR 完成即写 `pending` cue（缓存有内容），但**不推原文到 overlay**；
2. 翻译完成，同一 cue id 更新中文；
3. 翻译失败时保留原文，中文为空/未翻译；
4. 角标显示 `实时`；翻译失败的中文为空，不推送，留给后台补全。

## 4. 缓存即时匹配

启动或 seek 后：

```text
t = video.currentTime
track = TrackStore.get(mediaKey)
overlay.loadTrack(track.cues)
overlay.findCue(t)
```

| 当前位置 | 缓存状态 | 行为 |
|---|---|---|
| 有 cue | complete | 立即显示缓存，不抓音频 |
| 无 cue | complete | 显示缺口；不调用 API |
| 有 cue | partial | 立即显示缓存；继续 live 补后续缺失 |
| 无 cue | partial/无 | 从当前位置开始 live |

### 跳过已覆盖窗口

live 收到 VAD 段后，计算媒体时间区间：

```ts
start = captureStartVideoTime + t0
end   = captureStartVideoTime + t1
```

如果已有 cue 与这段音频重叠 ≥60%，且 cue 状态为 `ok`、`zh` 非空，跳过 ASR。无时间轴（`untimed`）的段不参与该判断，也不写缓存。

因此 partial 启动时：

- 当前时间已有 cache cue：立即显示；
- 当前段被 cache 覆盖：不重复请求；
- 未覆盖段：实时 ASR/翻译；
- **不会回头补当前时间之前的空白**。

## 5. 缓存状态与覆盖率

### status

- `partial`：未播放到结尾，或还在增量写入；
- `complete`：视频 `ended` 且已有 cue 时设置。

`complete` 表示“这一遍播放到结尾”，**不表示中文覆盖 100%**。

### 覆盖率

`TrackSummary` 提供两个独立数字：

- `progress`：cue 时间长度 / duration，近似视频覆盖；
- `usable`：有中文的 cue 时间长度 / duration，近似中文覆盖。

注意：当前算法是 cue 时长求和，不做区间并集，重叠 cue 可能让数值偏高；它用于展示和判断，不作为精确覆盖率。

### 缓存键

```text
v2 | topPageUrl | frameUrl | videoIndex | duration | normalizedSrc
```

- `topPageUrl` 是顶层页面，避免不同页面嵌入同一播放器时缓存串轨；
- `frameUrl` 是 iframe 页面；
- `normalizedSrc` 去掉 query/hash；blob/data 只保留 scheme；
- 当前实现不把 frameId 放进 key（frameId 会变）。

再 `sha256("v2|" + identity)`。旧 v1 缓存不会命中。

## 6. seek

用户拖动后：

1. content 在 `seeked` 时发送一次 `content.seek`；
2. SW `handleSeek`：
   - generation++；
   - 清空 live lines 和 ASR 队列；
   - 重置 VAD；
   - 清除 auto 暂停；
   - 重新发送 TrackRecord；
3. `handleTime` rebase：

```text
captureStartVideoTime = 新 currentTime
```

4. overlay 按新时间重新匹配 cache cue；
5. 缺失窗口继续 live。

保留缓存，不清 TrackRecord。

## 7. 暂停

统一 pause reason：

| reason | 触发 |
|---|---|
| `user` | 用户暂停视频 |
| `auto` | 字幕落后自动暂停 |
| `seek` | 预留/seek 过程 |
| `buffer` | 预留缓冲 |

capture 只有在 reason 集合为空时 resume。

### 自动暂停

条件：

- intent = live；
- 自动暂停开启；
- 本次播放尚未自动暂停；
- ASR 队列/in-flight 有实际积压；
- `currentTime - frontier > 2.5s` 持续 1.5s。

动作：

- 暂停视频 + capture；
- 页面内卡片 5 秒倒计时；
- 用户点“继续播放”立即恢复；
- 5 秒后自动恢复；
- 每次播放最多一次。

`frontier` 从当前 `captureStartVideoTime` 起算，不使用整条缓存轨的最大 end，避免从中间开始被旧缓存误判。

## 8. 失败模式

| 场景 | 行为 |
|---|---|
| 无音轨/静音 | 10 秒后提示未检测到音频 |
| tabCapture 失败 | 显示 getUserMedia 错误；不进入正常会话 |
| DRM | 提示不支持 |
| ASR 失败 | 状态 degraded；原文缺省，提示检查 Groq |
| 翻译失败 | 保留原文写入 cue（`failed`），实时不推送；后台补全待接入（当前为止仍可能停在未翻译） |
| ASR/翻译队列溢出 | 暂存内存溢出队列（上限 128），不丢段；落盘 backlog 尚未接入 |
| 实时翻译超时 | 单次 5 s，超时标 `failed`、不再重试；第二遍仍是原文 |
| complete 当前位置无 cue | 缺口，不补 |
| partial 当前位置无 cue | 从当前位置 live 补 |
| 缓存 key 不匹配 | 视为无缓存 |
| IndexedDB 满 | 写入 best effort；最多保留 50 条轨 |

## 9. 诊断对应

| 现象 | 先看 |
|---|---|
| 字幕超前/滞后 | `captureStartVideoTime`、`generation`、`captureEpoch`、seek 日志、角标时间 |
| 有缓存不显示 | `overlayVisible`、`currentCue`、mediaKey、track.status |
| 音频 0% | capturePaused、pauseReasons、offscreen.active、streamActive |
| 一直翻译中 | ASR 队列、in-flight、provider 错误 |
| 第二遍仍请求 | intent 是否为 cached、track.status 是否 complete |
| complete 仍空白 | 当前时间是否命中 cue；complete ≠ 全覆盖 |

调试入口见 [troubleshooting.md](troubleshooting.md)。

## 10. 第二遍与后台补全

- 只要轨道存在且 `cues > 0`（含 `partial`），popup 就走 `cached`：不抓音频、不请求 ASR/翻译，缺失区间显示空白并交给后台补全。
- 停止会话时先 `capture.flush` 等 VAD 尾段，再把未识别段与未翻译 cue 写入 backlog；4 s 后关闭 offscreen。
- 后台 `fs-backfill` alarm（1 min）先重译再识别，只操作没有活跃会话的 mediaKey；缺 Key 不计入失败次数。
- cached 里 `pending`/`failed` 的 cue 显示原文 +「未翻译」，补全完成后下次播放显示中文。
