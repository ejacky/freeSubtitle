# 字幕首帧与 capture 时间基准修复计划

- 状态：计划（未实施）
- 日期：2026-12-09
- 适用版本：0.3.0
- 关联 issue：[#14](https://github.com/ejacky/freeSubtitle/issues/14)

本文记录首条字幕出现前空窗、capture 暂停恢复后时间基准漂移、以及 0 秒起播锚定误判三个问题的排查结论与修复方案。实施完成后，把结论并回 [realtime-cache.md](realtime-cache.md) 与 [qa.md](qa.md)，并删除本文件。

## 1. 背景

实时链路的时间轴靠一个锚点加相对偏移换算：

```text
cue.start = captureStartVideoTime + segment.t0
cue.end   = captureStartVideoTime + segment.t1
```

`t0/t1` 是 VAD 段的样本时钟，约定“相对本次 capture 运行起点”。锚点由 service worker 维护。本计划修的是这个契约在三个边界上被破坏，以及首条字幕出现前的空窗——不是识别质量或分段参数问题。

## 2. 问题与根因

| # | 现象 | 根因 |
|---|---|---|
| A | 点「开始翻译」后 2–4 秒（开场长句最长 8 秒以上）页面完全空屏，只有角标是 `ON` | `extension/src/content/index.ts:68` 只在 `onSeek` 里调用 `showPlaceholder`，`activateFrame()` 不设占位；`extension/src/content/overlay.ts` 在“无 cue、无 live、无 placeholder”时直接 `hideCue()` |
| B | 用户暂停 ≥1 秒再继续，后续 cue 时间整体前移；写入 TrackStore 的 cue 也错位 | `extension/src/offscreen/capture.ts` 的 `pause()` 把 `vad` 置空，`resume()` 新建 `VadSegmenter`，样本时钟归零 → `t0` 变成相对“恢复点”；而 `extension/src/background/session-manager.ts` 只有自动暂停路径 `resumeAfterAutoPause()` 重设了锚点，普通暂停/继续路径 `reconcileCapture()` 没有 |
| C | 从 0:00 起播时锚点被后续 `content.time` 反复覆盖（最大偏一个上报周期，约 250ms） | `extension/src/background/session-manager.ts` 的 `updateFrame()` 与 `capture.started` 分支用 `!captureStartVideoTime` 判空，`0` 是合法锚点却被当成“未锚定” |

问题 B 的可见症状被实时字幕的渲染方式掩盖了：overlay 优先显示 rolling 的 `live` 行并且不按时间戳取 cue，所以继续播放后肉眼看起来正常。真实损伤是：

1. TrackStore 里 cue 时间错位 → 第二遍播放字幕位置错；
2. `cachedCovers()` 用错位区间判断“是否已被缓存覆盖”，可能误跳过或误请求；
3. 自动暂停的 `frontier` 由锚点与 cue 端点算出，错位后 lag 判断失真。

另：`reconcileCapture()` 的暂停有 180ms 去抖，这段时间音频样本仍在计入 VAD 时钟、视频时间却不前进，因此“恢复时重锚”比“让 VAD 时钟跨暂停保持单调”更准——后者会把这段偏差永久留在时间轴上。

## 3. 修复方案

### 3.1 background：时间基准（问题 B、C）

新增 `extension/src/lib/capture-clock.ts`，纯函数，沿用 `extension/src/lib/seek.ts` 的风格：

```ts
export const CAPTURE_UNANCHORED = -1;
export function isCaptureAnchored(anchor: number): boolean;      // finite && >= 0
export function anchorCaptureTime(current: number, sample: number, timeKnown: boolean): number;
export function segmentWindow(anchor: number, t0: number, t1: number): { start: number; end: number };
```

- `anchorCaptureTime`：已锚定则原样返回；未锚定且 `timeKnown` 且样本为有限非负数时取样本（**0 合法**）；否则保持 `CAPTURE_UNANCHORED`。
- `segmentWindow`：`start = max(0, anchor + t0)`，`end = max(start + 0.1, anchor + t1)`。

`Session` 字段：`captureStartVideoTime` 初值改为 `CAPTURE_UNANCHORED`；新增 `timeKnown: boolean`（`false`），表示 `currentTime` 是否来自真实的 `content.time`。

`extension/src/background/session-manager.ts` 改动点：

| 位置 | 改动 |
|---|---|
| `handleTime()` | 有限 `currentTime` 时置 `timeKnown = true` |
| `updateFrame()` | 仅当前帧（或尚未选帧）时锚定：`anchorCaptureTime(..., video.currentTime, true)`，同时 `timeKnown = true` |
| `capture.started` 分支 | 改用 `anchorCaptureTime(..., session.currentTime, session.timeKnown)` |
| `handleAudioSegment()` | 未锚定且 `timeKnown` 时先用 `currentTime` 自愈；仍无法锚定则记 `capture.unanchored` 并丢弃该段；时间窗改用 `segmentWindow()` |
| `transcribeOne()` | 时间窗改用 `segmentWindow()`，去掉重复的 `Math.max` 手写 |
| `reconcileCapture()` 恢复分支 | **核心修复**：`capturePaused = false` 后 `captureStartVideoTime = max(0, session.currentTime)`，并把 `anchor` 写进 `capture.resume` 日志 |
| `resumeAfterAutoPause()` | 删除重复的锚点赋值，重锚统一由 `reconcileCapture()` 负责 |
| `maybeAutoPause()` | `frontier` 计算前加未锚定守卫，不改变现有触发条件 |

`debugSnapshot()` 继续透传锚点，`-1` 即“未锚定”。

### 3.2 offscreen：只加契约注释

`extension/src/offscreen/capture.ts` 的 `pause()` / `resume()` 上注明：`resume()` 重建 `VadSegmenter`，样本时钟从 0 重启，service worker 会在发送 `capture.resume` 时重设 `captureStartVideoTime`；改这里必须同步改 `reconcileCapture()`。不改行为。

### 3.3 content：启动占位（问题 A）

`extension/src/content/index.ts` 的 `activateFrame()` 内、`attach()` 之后 `announce()` 之前：

```ts
if (intent === 'live') overlay?.showPlaceholder('正在生成字幕…', '正在等待语音…', 15_000);
```

- `setLive()` 收到字幕时会 `clearPlaceholder()`；`render()` 命中缓存 cue 时也会清，无需改 `overlay.ts` 或消息协议。
- `intent === 'cached'` 不加占位；partial（intent 为 live 但当前位置有缓存 cue）会先短暂出现占位，下一帧 `render()` 因命中 cue 立即清除。

### 3.4 测试

新增 `extension/tests/capture-clock.test.ts`：

1. `anchorCaptureTime(-1, 0, true) === 0`（0 秒是合法锚点）
2. `anchorCaptureTime(0, 12.5, true) === 0`（已锚定不重锚）
3. `anchorCaptureTime(-1, 12.5, false) === -1`（时间未知不锚定）
4. 样本为 `NaN` / 负数时保持 `-1`
5. `segmentWindow(10, .2, .5)` 得到 `{10.2, 10.5}`；`end - start >= 0.1`；负 `start` 夹到 0

`extension/tests/vad.test.ts` 追加契约用例：新建实例的样本时钟从 0 开始（先喂 2s 静音 + 1s 音 + 1s 静音让 `t1 ≈ 4`，再新建实例喂 1s 音 + 1s 静音，断言其 `t0 < 1`），把 service worker 依赖的“每实例重置时钟”钉住。

占位与重锚时序无法单测，写入 `qa.md` 手动项。

### 3.5 文档同步

| 文件 | 改动 |
|---|---|
| `realtime-cache.md` §3 时间映射 | 明确锚点在启动 / seek / capture 恢复三处建立，`t0/t1` 相对“本次 capture 运行起点” |
| `realtime-cache.md` §7 暂停 | 补一句：恢复捕获会重建 VAD 并同步重锚 |
| `realtime-cache.md` §9 诊断对应 | 加一行“暂停继续后字幕时间前移 → 看 `capture.resume` 日志的 anchor 与 `generation`” |
| `qa.md` 实时 | 加“首条字幕前有占位”“暂停 ≥1 秒再继续后时间仍对得上” |
| `qa.md` seek / 时间轴 | 「seek 后 rebase」扩为「seek / capture resume 后 rebase」，并加「从 0:00 起播不漂移」 |
| `troubleshooting.md` §3 | 表格加“暂停继续后整体前移”；注明 `captureStartVideoTime = -1` 表示未锚定；旧缓存里已错位的 cue 需清缓存 |
| `architecture.md` 关键点 | `capture pause reason` 一条补上“seek / 恢复捕获后 rebase 时间基准” |

## 4. 验收

命令：

```bash
cd extension
npm run typecheck
npm test
npm run build
```

手动（加载 `extension/dist`）：

1. 无缓存视频点开始 → 立刻出现「正在生成字幕…」→ 首条字幕出现后消失；
2. 播放 30 秒后暂停 10 秒再继续 → 后续字幕时间与 `currentTime` 对得上，`capture.resume` 日志 anchor ≈ 恢复时的 `currentTime`；
3. 从 0:00 起播 → `captureStartVideoTime` 保持 0，不跳到约 0.25；
4. 诊断 JSON 中 live 会话不再出现 `captureStartVideoTime = -1`。

## 5. 不修的项与已知取舍

- `minSpeechMs=400` / `maxSegmentMs=8000` 造成的首段延迟与短句丢弃，是“实时优先”的既定取舍，不改。
- 0.3.0 期间暂停过并已写入缓存的视频，cue 时间可能已错位，需清缓存重录；本次不做迁移。
- 仓库目前没有任何 CI workflow，缺少 `Done #N` 自动关闭链路；本次不安装，issue 保持 open。
- 占位符在“开始后立刻暂停”时会一直显示到恢复，与 seek 占位行为一致，接受。

## 6. 实施清单

- [ ] issue [#14](https://github.com/ejacky/freeSubtitle/issues/14) 已建
- [ ] 新增 `extension/src/lib/capture-clock.ts`
- [ ] `extension/src/background/session-manager.ts`：`timeKnown`、锚定、`reconcileCapture` 重锚、`segmentWindow` 接入
- [ ] `extension/src/content/index.ts`：启动占位
- [ ] `extension/src/offscreen/capture.ts`：契约注释
- [ ] 新增 `extension/tests/capture-clock.test.ts`，补 `vad.test.ts` 契约用例
- [ ] 同步 4 份文档（见 3.5）
- [ ] `npm run typecheck && npm test && npm run build` 全绿
- [ ] 手动 QA 四条
- [ ] 提交：`fix: ... (Refs #14)`
