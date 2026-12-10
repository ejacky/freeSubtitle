# 字幕首帧与 capture 时间基准修复方案

- 状态：已实施（含复审修复）
- 日期：2026-12-10
- 适用版本：0.4.2
- 关联 issue：[#14](https://github.com/ejacky/freeSubtitle/issues/14)

本方案修复首条字幕前空窗、capture 暂停/恢复后时间基准漂移、0 秒起播锚定误判，以及旧 epoch/旧 generation 段在重锚后错算。

## 1. 时间基准

新增 `extension/src/lib/capture-clock.ts`：

```ts
CAPTURE_UNANCHORED = -1;
isCaptureAnchored(anchor);
reanchorValue(timeKnown, currentTime);
anchorCaptureTime(current, sample, timeKnown);
computeSegmentAnchor(currentTime, t1, timeKnown);
computeSegmentWindow(anchor, t0, t1);
canAnchorFromVideo(activeFrameId, frameId, video);
```

约定：

- `0` 是合法锚点；
- `-1` 表示未锚定；
- `computeSegmentWindow` 对未锚定/NaN/Infinity/负值返回 `null`；
- `canAnchorFromVideo` 排除占位帧（`area` 与 `duration` 都为 0）、非当前帧与无效 `currentTime`；
- 锚点与 epoch 由 background 统一维护。

## 2. 未锚定自愈

`audio.segment` 是段结束后发出，`currentTime ≈ 段尾`，因此兜底锚点为：

```text
anchor = max(0, currentTime - t1)
```

只用于首段/异常兜底，正常路径由 `updateFrame`（音频时钟启动前的首个真实视频）与 `capture.started` 建立锚点。音频时钟启动后一律不再用迟到的 `video.currentTime` 建锚，否则迟到视频会把「从捕获起点到那一刻」的偏移整段写进缓存。自愈原始值 `currentTime - t1` 为负（视频在捕获开始后才（重）开始）时不钳到 0，而是判定无法对齐：`timeKnown=false` 或无法对齐时按锚点 0 只做实时显示、不写缓存（`untimed`）；其余无法锚定的情况丢弃该段并记录 `capture.unanchored`。

## 3. ASR 队列快照

`AsrItem` 增加：

```ts
start: number;
end: number;
persist: boolean;
```

- 入队前用 `computeSegmentWindow()` 算好；
- `cachedCovers` 使用同一窗口；
- `transcribeOne` 只读 `item.start/item.end`；
- `persist=false` 表示该段没有真实视频时间（0 基准），只出实时字幕，不写 TrackStore、不参与 `cachedCovers`；
- 不读当前 `captureStartVideoTime`。

## 3.1 复审修复（2026-12-10）

第一版实现被两位审核代理发现一处回归，已修：

- **占位帧被当成 0 秒视频**：content 在本帧没有 `<video>` 时会发 `ZERO`（`area`、`duration`、`currentTime` 全为 0）。第一版只校验 `currentTime >= 0`，「0 是合法锚点」使它直接把整场锚定到 0，fallback 之后出现的真实视频也纠正不回来。现在 `updateFrame` 用 `canAnchorFromVideo()` 过滤，占位帧只更新帧信息、不参与锚定也不置 `timeKnown`。
- **过滤占位帧后，popup 启动的 fallback 会话曾整场静音**：popup 只要找到视频就带 `mediaKey`，但 content 可能始终选不中那个 video（probe 阈值 40×30 与 registry 阈值 80×45 不同）。这类会话没有 `content.time`，原先靠 `ZERO` 锚 0 才出字幕。现在按「是否知道视频时间」判定：未锚定且 `timeKnown=false` 时按 0 起算并接受该段，同时标记 `persist=false`，只显示实时字幕、不写 TrackStore，避免 0 基准时间污染第二遍缓存。
- **无时间轴的会话后来又出现视频**：一旦按 0 基准出过段就把 `untimed` 置真，此后 `updateFrame` 不再用迟到的 `video.currentTime` 建锚（否则整段 δ 会被写进缓存，且 δ 没有上界），改由首段自愈 `anchor = currentTime - t1` 建立时间轴（误差 ≤250ms）；seek 会重置该标记。
- `capture.resume` 的 offscreen 侧不再因「未处于 paused」提前返回：后台每次恢复都会递增 epoch 并重锚，VAD 时钟必须同步重启；丢一次 `capture.pause` 的代价是丢弃一段未完成的语音，而不是永久 epoch 失步、整场丢段。
- 顺带清理：删除从未被调用的 `shouldAnchorFrame`（其语义与生产实现相反）、删除只写不读的 `AsrItem.anchor`、补 `OffscreenDebug.epoch`。
- 新增 `tests/session-timeline.test.ts`：仓库第一个 `SessionManager` 接线用例，覆盖「当前帧的占位帧不锚定」「首个真实视频锚定且之后的占位帧不覆盖」「暂停恢复重锚 + epoch++」「旧 epoch 段被丢弃」「无时间轴会话接受但写不进缓存」。变异验证：去掉 `canAnchorFromVideo` 的占位帧判据、删掉 `beginResume` 的锚点赋值、或让无时间轴的段照常落缓存，都会有用例变红。

## 4. capture epoch

`background` 是 epoch 唯一事实来源：

```text
beginResume:
  epoch++
  anchor = reanchorValue(timeKnown, currentTime)
  post capture.resume { epoch }
```

offscreen：

- `start`：使用命令 epoch；
- `resume(epoch)`：即使未 paused 也同步 epoch、重置 VAD、重建，回 `capture.resumed { epoch }`；
- `pause()`：flush 旧段，回 `capture.paused { epoch }`；
- `setGeneration`：不改 epoch；
- `onSegment` 回调携带 epoch。

background 入队前同时校验：

```ts
generation === session.generation && epoch === session.captureEpoch
```

旧段在 resumed 前到达按旧锚点入队；resumed 后到达因 epoch 不匹配丢弃。`capture.resumed` 只是 ACK，不改锚点。

## 5. auto-pause

auto-pause 与普通 pause 一致：

```text
capture.pause → flush 旧段 → vad=null
恢复 beginResume → epoch++ → 重建 VAD
```

`resumeAfterAutoPause()` 不直接写锚点；由 `beginResume()` 统一处理（注：自动暂停已在 0.4.2 移除，该函数不再存在；`beginResume()` 仍用于用户暂停恢复）。

## 6. 短暂停

不对 <180ms 短暂停强制 pause+resume：

- 约 100ms 漂移实时不可感知；
- 强制 reset 可能丢首字/字幕闪断；
- 多次快速暂停会累积，主要影响第二遍定位；
- 写入已知限制，QA 不要求短暂停完全无漂移。

## 7. 守卫

- `updateFrame`：只在音频时钟启动前、且 `activeFrameId === frameId` 时锚定；启动后的首锚由 `handleAudioSegment` 的自愈给出（`handleTime` 只在 seek 分支写锚）；
- stale generation/epoch 段先守卫，再更新 `lastAudibleAt/lastSegmentAt`；
- `handleTime`：finite/>=0 才 `timeKnown=true`；
- `cachedCovers`：未锚定短路（自动暂停已移除，`maybeAutoPause` 不再存在）；
- `segmentWindow` 为 null 时不入队。

## 8. 首帧占位

`activateFrame()` / `onSeek()` / `onChange()` / `onSourceChange()` 统一走 `showIdlePlaceholder()`：

```text
播放中无 cue：正在生成字幕… / 正在识别，请稍候…（30s）→ 再 10s 自动收起
暂停：已暂停，继续播放后生成字幕
已播完：视频已播完，请拖动进度或重新播放
```

- 仅 `intent === 'live'`；
- 当前位置有缓存 cue 不显示；
- cached 不显示；
- 播放中的占位在 30s 后换成兜底文案，再 10s 收起，避免静音/无语音时永久挂着；
- 暂停/已播完的提示不设兜底定时器；
- 切 frame 时重置 `lastPaused` 并按当前播放状态显示；
- 首条 `setLive`/缓存命中时清除；暂停态收到实时行时不清（避免清掉暂停提示）；
- 视频已播完时 `activateFrame` 不再调用 `play()`。

## 9. 旧缓存失效

`TrackRecord.timelineVersion = 2`：

- 新轨写入；
- `getTrack` 比较；
- 旧 0.3.0 记录无字段 → 忽略；
- 发布说明写明旧字幕缓存失效，需要重新生成。

## 10. 诊断

Session 统计：

```text
unanchoredCount
staleSegmentCount
selfHealedCount
```

Debug 页面展示 anchor/timeKnown/captureEpoch 与上述计数。

## 11. 测试

- `tests/capture-clock.test.ts`：锚点、自愈、窗口、frame 守卫；
- `tests/capture-session.test.ts`：beginResume、generation+epoch 守卫；
- `tests/track-store.test.ts`：timelineVersion/旧轨；
- 手动：首帧占位、暂停 10s、auto-pause、seek、0:00、旧缓存、诊断 anchor/epoch。

## 12. 已知取舍

- 短暂停 <180ms 约 100ms 漂移不修；
- 旧错位缓存不迁移，直接失效；
- 不调整 VAD 分段参数。

## 13. 复审未做的后续项

- `capture.resume` 若在断连窗口丢失，background 会认为已恢复而 offscreen 永久 paused：需要 ACK 超时重发，属可靠性改造，单独立项；
- 「初始锚点早于音频时钟零点」：`updateFrame` 在 overlay 激活时用当时的 `video.currentTime` 建锚，而 VAD 的 t0 原点是 `capture.start` 之后；两者相差一次启动延迟（粗估 50–500ms），表现为整场 cue 略微偏早。彻底修需要 `capture.started` 时向 content 请求一次新鲜 `currentTime`；
- 同 tab 换源 / SPA 导航 / iframe 重载既不重算 `mediaKey` 也不重锚（旧问题），新视频的 cue 会写进旧 track；
- 「epoch → anchor 映射表」重构（让暂停前已发出的旧段也能落到正确位置），当前直接丢弃；
- `capture.pause` 丢失时会丢掉一段未完成语音（≤8s）换取 epoch 一致；重复 `capture.resume` 不做幂等，未来加 ACK 重发时必须让同 epoch 的重复 resume 不重建 VAD；
- 恢复瞬间最多丢 250ms 音频（恢复由 `content.time` 的 250ms 上报驱动）；
- `package-lock.json` 的 `version` 仍落后（发布前用 `npm install --package-lock-only` 统一）。
