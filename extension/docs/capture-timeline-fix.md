# 字幕首帧与 capture 时间基准修复方案

- 状态：已实施（v8）
- 日期：2026-12-10
- 适用版本：0.3.1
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
shouldAnchorFrame(activeFrameId, frameId);
```

约定：

- `0` 是合法锚点；
- `-1` 表示未锚定；
- `computeSegmentWindow` 对未锚定/NaN/Infinity/负值返回 `null`；
- 锚点与 epoch 由 background 统一维护。

## 2. 未锚定自愈

`audio.segment` 是段结束后发出，`currentTime ≈ 段尾`，因此兜底锚点为：

```text
anchor = max(0, currentTime - t1)
```

只用于首段/异常兜底，正常路径由 `capture.started` / `handleTime` 建立锚点。仍无法锚定时丢弃该段并记录 `capture.unanchored`。

## 3. ASR 队列快照

`AsrItem` 增加：

```ts
anchor: number;
start: number;
end: number;
```

- 入队前用 `computeSegmentWindow()` 算好；
- `cachedCovers` 使用同一窗口；
- `transcribeOne` 只读 `item.start/item.end`；
- 不读当前 `captureStartVideoTime`。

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

`resumeAfterAutoPause()` 不直接写锚点；由 `beginResume()` 统一处理。

## 6. 短暂停

不对 <180ms 短暂停强制 pause+resume：

- 约 100ms 漂移实时不可感知；
- 强制 reset 可能丢首字/字幕闪断；
- 多次快速暂停会累积，主要影响第二遍定位；
- 写入已知限制，QA 不要求短暂停完全无漂移。

## 7. 守卫

- `updateFrame`：只锚定 `activeFrameId === frameId`；未选帧时由 `capture.started`/`handleTime` 建锚；
- stale generation/epoch 段先守卫，再更新 `lastAudibleAt/lastSegmentAt`；
- `handleTime`：finite/>=0 才 `timeKnown=true`；
- `cachedCovers` / `maybeAutoPause`：未锚定短路；
- `segmentWindow` 为 null 时不入队。

## 8. 首帧占位

`activateFrame()` 在 attach 后显示：

```text
正在生成字幕… / 正在识别，请稍候…（30s）
```

- 仅 `intent === 'live'`；
- 当前位置有缓存 cue 不显示；
- cached 不显示；
- seek 时同样使用 30s 文案，且当前位置有缓存 cue 不显示；
- 暂停时显示「已暂停，继续播放后生成字幕」，不设 fallback；
- 切 frame 时重置 `lastPaused` 并按当前播放状态显示；
- 首条 `setLive`/缓存命中时清除。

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
