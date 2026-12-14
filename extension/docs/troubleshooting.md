# 排查指南

适用版本：0.4.2

## 1. 打开诊断页

入口：

- Popup 底部 → 诊断；
- 设置页 → 打开诊断页；
- 或直接打开 `chrome-extension://<id>/debug.html`。

诊断页每秒刷新；页面隐藏时暂停轮询。

## 1.1 默认翻译服务无法工作

默认翻译为 DeepL。

- 缺 DeepL Key：Popup 会提示补 Key，不会自动切 OpenCode；
- Free Key 以 `:fx` 结尾，使用 `api-free.deepl.com`；
- 401：Key 无效；
- 456：DeepL 额度用尽；
- 429：请求过于频繁；
- 网络受限：确认代理；
- 仍不可用：确认已填 OpenCode Go Key，系统会自动切换（不需要手动选择）。

## 1.2 停止翻译后 hover 视频仍出现字幕框

优先检查 content script 是否仍在运行：

- 正常停止会发送 `session.stopped`，content 应销毁 overlay 并停止 `VideoRegistry`；
- 若消息丢失/SW 挂起，content 会通过 heartbeat 租约（30s 无消息）自动清理；
- 若仍出现，查看页面是否还有 `#free-subtitle-overlay-host`，并重新加载页面。

## 1.3 长时间使用后卡顿

- content 停止后不应继续定时扫描页面；
- 若视频列表页持续卡顿，可在 Chrome Task Manager 查看扩展 CPU/内存；
- 记录 `VideoRegistry`/overlay 是否仍在运行。

## 2. 先看哪里

按顺序：

1. **正在翻译的页面**：title/URL、会话状态、currentTime/duration、paused/muted/DRM；
2. **当前字幕**：实时/缓存、原文、中文、cue 时间；
3. **可能的问题**：自动生成的提示；
4. **音频/Capture**：音频电平、capturePaused、pauseReasons；
5. **ASR/翻译**：队列、in-flight、provider；
6. **缓存**：status、cue 数、覆盖率；
7. **日志**：最近错误。

## 3. 字幕和视频不匹配

### 先看角标

- `缓存 12.3s`：当前字幕来自缓存；数字应接近视频 `currentTime`；
- `实时`：当前来自实时链路；
- `实时 · 翻译中`：原文已上屏，中文未完成。

### 对照表

| 现象 | 可能原因 | 看什么 |
|---|---|---|
| 角标缓存时间与 currentTime 差很多 | mediaKey 串视频、缓存匹配错、seek 未 rebase | `mediaKey`、`lastSeekFrom/To`、`captureStartVideoTime` |
| 实时字幕整体超前/滞后 | captureStart 或 t0/t1 映射错 | `captureStartVideoTime`、`generation`、seek 日志 |
| 缓存 cue 存在但 overlay 不显示 | overlay 未加载 track、当前时间在 gap | `overlayVisible`、`currentCue`、track.cues |
| overlay 已激活但完全无字幕 | `subtitles.track` 未发送/发送时 activeFrame 未建立 | `subtitles.track_sent`、`overlay.activate`、`track.cues` |
| 暂停继续后整体前移 | capture 恢复未重锚/旧 epoch 段 | `captureStartVideoTime`、`captureEpoch`、`capture.resume` |
| 多次快速暂停后缓存偏移 | <180ms 短暂停约 100ms 漂移会累积 | 诊断 anchor、`capture.resume`；清缓存重录 |
| 暂停继续后字幕不再更新 | `capture.resume` 丢失或 epoch 不一致，段全被丢弃 | `captureEpoch`、`staleSegment`、`capture.epoch_mismatch`，重新开始翻译 |
| 字幕内容串到另一部视频 | 缓存 key 冲突 | `mediaKey`、pageUrl、duration、videoIndex |

### 处理

- 拖到有 cue 的位置，看角标是否变化；
- 清空缓存后重新实时确认；
- 若只有某个视频错，优先怀疑 mediaKey；若所有视频错，优先怀疑时间轴/rebase。

## 4. 音频 0%

### 诊断页看

- `audioLevel` 是否持续 0；
- `audioLevelHistory` 是否有波动；
- `capturePaused` / `pauseReasons`；
- `offscreen.active` / `paused`；
- `streamActive`；
- `processorMode`（worklet/script/none）；
- 视频 `muted` / 标签页是否静音。

### 判断

| 状态 | 含义 |
|---|---|
| audioLevel 有波动 | capture 链路正常，问题在 ASR/翻译 |
| audioLevel 0，capturePaused=true | 被 user 暂停（seek/buffer 为预留原因） |
| audioLevel 0，capturePaused=false | tabCapture/静音/DRM/Worklet 问题 |
| offscreen.active=false | capture 未启动或已结束 |
| streamActive=false | 音频轨道结束 |
| processorMode=none | AudioWorklet/ScriptProcessor 未接上 |

### 常见原因

- 视频本身 muted；
- 标签页静音；
- DRM 视频；
- tabCapture 权限/约束失败；
- 视频没有音轨。

日志里看：

```text
capture.started
capture.error
capture.pause
capture.resume
capture.stale_segment
capture.unanchored
```

## 5. 一直“翻译中”

- ASR 队列是否积压；
- `asrInFlight` 是否长期为 1；
- provider 是否 `ok=false`；
- 最近错误是否有 401/429/超时；
- 文本是否被拒绝/校验失败。

如果原文也不出，先查 ASR；如果原文出但中文不出，查翻译 provider。

### 5.1 某一段一直显示「缓存 未翻译」

先看停在哪个时间点、popup 当时是「翻译中」还是 idle：

- **会话还在直播**：失败 cue 会进入会话内重试队列（8s 后再试，最多 2 次，日志 `session.cue_retry_ok/failed/giveup`）。把进度条拖回该时间点会立即重试一次。
- **会话已停止**：任务交给后台 backfill。alarm 为 `fs-backfill`，每分钟一次；日志看 `backfill.tick_start` / `backfill.translate_retry` / `backfill.no_provider` / `backfill.lease_busy`。
- **一直不恢复**：确认 `chrome.alarms.get('fs-backfill')` 存在；确认 DeepL/OpenCode Key 可用；补 Key 后 backfill 会按退避重试，不再在 3 次后丢弃。

## 6. 有缓存但第二遍仍请求

确认：

- track.status 是否 complete；
- 当前时间是否有 cue；
- 当前 VAD 段是否被 cache cue 覆盖 ≥60%；
- intent 是否 cached（complete 才走 cached）；
- mediaKey 是否一致。

partial 的设计就是“补缺失”，请求 API 是正常的。

## 7. complete 但当前没有字幕

`complete` 只表示播放到结尾，不表示全部时间有中文。

可能：

- 当前时间在 cue 之间；
- 静音/无语音；
- 翻译失败；
- 缓存有缺口。

看 `currentCue.visible`、track.cues、当前时间；不是播放器坏了。

## 8. 日志速查

| event | 含义 |
|---|---|
| `seek` | 拖动，from/to/generation |
| `capture.pause` | capture 暂停：reasons、at |
| `capture.resume` | capture 恢复：oldAnchor/newAnchor、epoch、generation |
| `capture.self_healed` | 音频时钟启动后，用 `currentTime - t1` 建立锚点（迟到视频的主路径） |
| `capture.untimed` | 该会话没有可用时间轴（无视频时间或视频在捕获开始后重开）：按 0 显示、不写缓存 |
| `capture.unanchored` | 无法锚定且不属于 untimed，该段被丢弃 |
| `capture.stale_segment` | 段的 generation/epoch 不匹配，被丢弃 |
| `capture.epoch_mismatch` | offscreen 回报的 epoch 与 background 不一致 |
| `capture.flushed` | 停止前 VAD 尾段已 flush 并回执，随后才关闭会话 |
| `session.pending_segments` | 停止时有 N 段尚未识别，已写入 backlog |
| `backfill.tick` | 后台补全完成一轮（翻译/识别条数） |
| `pipeline.spill_asr` / `pipeline.spill_translate` | 内存队列溢出、转入溢出队列或 backlog |
| `provider.failure` | ASR/翻译失败 |
| `tab.send_failed` | content 未连上/页面刷新 |

诊断页音频面板的 `anchor` / `timeKnown` / `untimed` / `captureEpoch` / `offscreenEpoch` / `staleSegment` / `selfHealed` 依次对应：当前锚点（`-1` 为未锚定）、是否已拿到视频时间、是否降级为「只显示不写缓存」、background 认为的 epoch、offscreen 自己的 epoch、被丢弃的旧段计数、自愈建锚次数。

## 10. 复制信息

诊断页：

- 复制可读摘要；
- 复制诊断 JSON。

JSON 会脱敏 Key、Bearer、URL query。报问题时附上：

- 视频 currentTime；
- 字幕角标；
- `mediaKey`；
- `captureStartVideoTime`；
- `pauseReasons`；
- 最近 seek/audio/provider 日志。
