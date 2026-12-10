# 架构

实时/缓存细节见 [realtime-cache.md](realtime-cache.md)，两层 IndexedDB 交接见 [cache.md](cache.md)，音频切段见 [whisper-segmentation.md](whisper-segmentation.md)。

## 数据流

```text
Popup / Options / Debug
  │ runtime message
Service Worker
  ├─ tabCapture streamId
  ├─ content script 注入 / 当前视频探测
  ├─ session 状态机（写者租约：一个 mediaKey 同时只有一个写者）
  ├─ LivePipeline：ASR worker(1) ──► 翻译 worker(1)（互不阻塞）
  ├─ TrackWriter / TrackStore（cue + gaps + endedAt）
  ├─ Backlog（IndexedDB：未识别段 + 待翻译 cue，≤40 段 / 7 天）
  └─ Backfill worker（chrome.alarms，1 min，先重译后识别）
  │ Port
Offscreen（抓取 + 回放 + VAD + WAV）
  │
Providers：Groq Whisper / 翻译自动链（DeepL 优先，不可用回落 OpenCode Go）
```

- **Service Worker**：会话、frame 选择、ASR、翻译、缓存、自动暂停、诊断快照。ASR 与翻译是两条独立队列，翻译慢不会阻塞识别；识别完成立即写 `pending` cue。
- **Backlog + Backfill**：会话停止/失败时把未识别音频与待翻译 cue 落盘；后台 alarm 在无活跃会话时补全（识别 + 当场翻译），补好后第二遍从缓存直接读中文。
- **Offscreen**：`getUserMedia({ chromeMediaSource: 'tab' })` 抓标签页音频；单独 playback AudioContext 回放原声；AudioWorklet 采集 16k PCM；VAD 分段；WAV + base64。
- **Content**：发现 `<video>`、overlay、播放时间/seek、暂停控制、缓存字幕加载。
- **iframe**：用 `webNavigation` 列出 frame，按实际 origin 请求可选 host 权限；逐 frame 注入，不依赖 `allFrames`；只让 active frame 播放/取消静音。
- **Popup**：开始/停止/继续播放；`cues > 0` 即走 cached（含 partial），只读缓存、不抓音频，并显示后台补全进度。
- **Options**：Groq + 当前翻译服务 Key、测试、输出、隐私同意、清缓存；识别固定实时优先，不暴露 ASR 参数。
- **Debug**：当前翻译页面、当前字幕、音频/capture、ASR、provider、缓存、日志。

## 关键点

- **只有音频链路**：不做字幕轨或 YouTube timedtext。
- **任意位置开始**：不 seek 0；从当前 `video.currentTime` 开始。
- **缓存即时匹配**：开始/seek 时先把 TrackRecord 发给 content，overlay 先显示当前位置缓存 cue，再补缺失窗口。
- **按时间区间补缺**：VAD 段映射到媒体时间；被已有缓存 cue 覆盖 ≥60% 的段跳过 ASR（无时间轴的 `untimed` 段例外，它不参与该判断也不写缓存）。
- **capture pause reason**：目前只产生 `user` / `auto`（`seek` / `buffer` 是预留值），集合为空才 resume；seek 与 capture 恢复（pause → resume）都 rebase 时间基准，恢复时同时递增 capture epoch。
- **base64**：Chrome 扩展消息不能直接传 `ArrayBuffer`，offscreen 编码 WAV base64。
- **日语固定**：源 `ja`，目标 `zh-CN`。
- **缓存 key**：`mediaKey = sha256("v2|" + topPageUrl|frameUrl|videoIndex|duration|normalizedSrc)`；TrackStore 在 IndexedDB。
- **Key 隔离**：`chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })`。

## 失败模式

| 场景 | 行为 |
|---|---|
| ASR 不可用 | 提示检查 Groq Key/网络；字幕停止更新 |
| 翻译失败 | 原文保留，中文显示未翻译/翻译中 |
| tabCapture 失败 | 提示具体 getUserMedia 错误 |
| DRM | 检测 `video.mediaKeys`，提示不支持 |
| SW 被终止 | offscreen 心跳重连；会话不可恢复时停止 |
| 自动暂停 | 最多一次，5 秒倒计时 + 页面继续按钮 |
| 背景标签页 | rAF 被节流，字幕可能不刷新 |

## 扩展点

- 新 ASR：实现 `AsrProvider`，在 `providers/registry.ts` 注册。
- 新翻译：实现 `ChatProvider`；当前构建 OpenCode Go 与 DeepL，按设置选择。
- 新视频站点：不需要额外适配；content 选择最大可见 `<video>`。
