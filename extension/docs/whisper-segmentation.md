# Whisper 音频切段与视频字幕识别

本文介绍 freeSubtitle 如何把在线视频的音频切成片段，再交给 Groq Whisper 识别，最后翻译成中文字幕。

当前默认翻译为 DeepL、Whisper 固定为 `whisper-large-v3-turbo`；OpenCode Go 可选，`whisper-large-v3` 仅内部评测。

先说明范围：

- 本文**不是**视频剪辑或视频文件切割教程；
- 扩展**不修改原视频**，也不生成新的视频文件；
- 实际切的是**送给 ASR 的音频片段**；
- 片段的时间轴仍对应原视频，字幕叠加在原播放器上。

## 1. 为什么需要切段

Whisper 不适合把整部视频一次性送进去：

- 视频可能几十分钟；
- 上传体积和请求时间不可控；
- 实时字幕需要边播边出；
- 长时间静音/音乐容易触发幻觉；
- 失败时整段重试代价太大。

因此链路是：

```text
视频标签页音频
→ 16 kHz 单声道
→ 能量 VAD 检测语音
→ 切成数秒片段
→ 16-bit WAV
→ Groq Whisper
→ 日语 ASR
→ 翻译
→ 字幕 overlay
```

## 2. 整体流程与代码位置

```text
tabCapture
  → AudioWorklet 混音 / 重采样
  → 16 kHz mono Float32
  → 能量 VAD
  → SpeechSegment
  → WAV
  → Groq /audio/transcriptions
  → 日语文本
  → 翻译 provider
  → DB1 / DB2 + 字幕
```

主要代码：

| 阶段 | 文件 |
|---|---|
| 标签页音频捕获 | `extension/src/offscreen/capture.ts` |
| 16 kHz 混音/重采样 | `extension/public/worklet/pcm-tap.js` |
| VAD 切段 | `extension/src/offscreen/vad.ts` |
| WAV 编码 | `extension/src/offscreen/wav.ts` |
| ASR provider | `extension/src/lib/providers/openai-asr.ts` |
| ASR 调度/翻译 | `extension/src/lib/translate/service.ts` |
| 会话/prompt/时间轴 | `extension/src/background/session-manager.ts` |
| 设置 | `extension/src/lib/settings/*` |

## 3. 音频捕获

扩展使用 `chrome.tabCapture` 捕获当前标签页音频：

- 不依赖麦克风；
- 不需要系统回环；
- 捕获期间原标签页会被 Chrome 静音；
- 扩展把捕获流重新播放到扬声器，用户仍能听到原声；
- 只处理音频，不处理视频画面。

AudioWorklet 做两件事：

1. 多声道混合为单声道；
2. 重采样到 16 kHz。

Whisper 的输入要求接近 16 kHz 单声道；这样也能降低上传体积和 VAD 计算量。

## 4. VAD 如何切

VAD（Voice Activity Detection）用音频能量判断“有没有人在说话”。

核心参数：

| 参数 | 默认 | 作用 |
|---|---:|---|
| `frameMs` | 20 ms | 每 20 ms 分析一次 |
| `startFrames` | 3 | 连续 3 帧有声才认为语音开始 |
| `minSpeechMs` | 400 ms | 少于 400 ms 的片段丢弃 |
| `silenceMs` | 600 ms | 静音超过 600 ms 结束当前段 |
| `maxSegmentMs` | 8000 ms | 最长 8 秒，超时强制切段 |
| `preRollMs` | 200 ms | 语音开始前多保留 200 ms |
| `overlapMs` | 300 ms | 强制切段时下一段带回 300 ms 重复音频 |

### 4.1 一段语音的典型过程

```text
9.8s   preRoll 开始保留
10.0s  检测到连续有声
10.4s  minSpeech 满足
11.0s  停顿
11.6s  silence 600ms 满足 → 切段
```

输出：

```text
t0 = 9.8s
t1 = 11.6s
```

### 4.2 超过最长长度

连续说话超过 8 秒时：

```text
0s ───────────── 8s ─────────── 16s
      第一段 8s        第二段
```

强制切段时：

- 第一段结尾保留 300 ms；
- 第二段开头重复这 300 ms；
- 后续通过文本重叠去重，避免边界丢词。

### 4.3 参数取舍

| 参数 | 调大 | 调小 |
|---|---|---|
| `maxSegmentMs` | 上下文更完整，但字幕更晚 | 延迟低，但容易切在词中间 |
| `silenceMs` | 长句不易拆开，但等待更久 | 出字快，但可能拆句 |
| `minSpeechMs` | 过滤杂音 | 保留“はい”等短句，但可能收噪声 |
| `preRollMs` | 保留完整起始辅音 | 可能漏首字 |
| `overlapMs` | 边界更安全 | 重复音频/文本更多 |

## 5. 固定实时分段

当前不向用户暴露分段参数，固定为：

| 参数 | 值 |
|---|---:|
| maxSegment | 8000ms |
| silence | 600ms |
| minSpeech | 400ms |
| preRoll | 200ms |
| overlap | 300ms |

设计目标是实时优先：延迟最低、行为稳定。内部 A/B 才调整这些参数。

## 6. Whisper 模型

生产默认固定：

```text
whisper-large-v3-turbo
```

特点：

- 更快、成本更低；
- 适合实时字幕；
- 语言固定为日语 `ja`；
- `temperature=0`；
- 请求 `/audio/transcriptions`；
- 返回 `json`；
- 模型不可用时明确失败，不会静默换模型。

`whisper-large-v3` 只保留在内部评测，不进入设置页。

## 7. Prompt

固定使用上一句 ASR 文本作为 prompt，最多约 160 字符。

Whisper 的 `prompt` 是解码上下文，不是指令。上一句可能帮助连贯，也可能导致串句/重复，因此属于内部可调项，不向用户暴露。

## 8. 使用步骤

1. 加载 `extension/dist`；
2. 设置页填写 Groq Key；
3. 翻译自动选择（DeepL 优先，不可用切 OpenCode Go），填任一 Key；
4. 勾选隐私同意；
5. 打开有日语语音的 VOD；
6. 点扩展 → 开始翻译；
7. 第二次播放时优先使用缓存。

识别固定为实时优先，不需要选择模型、分段或 Prompt。

## 9. 常见问题

### 为什么切段会重复？

强制切段时保留 300 ms 重叠音频，避免边界丢词；后续做文本去重。

### 为什么“はい”可能被漏掉？

`minSpeechMs=400` 会丢弃过短片段；这是实时优先的取舍。

### 为什么人名总是错？

Whisper 不知道正确写法；当前版本不暴露术语表，专有名词不保证正确。

### 为什么音乐段也有字幕？

能量 VAD 只能判断“响不响”，不能区分人声和音乐；音乐/掌声可能被送进 ASR。

### 为什么不直接切视频文件？

本项目只做字幕，不修改视频；切的是音频片段。

## 10. 已知限制

- 只支持可重放 VOD；直播/DRM 不支持；
- 只支持日语 → 简体中文；
- 不做说话人分离；
- 不做视频剪辑；
- 不做本地 Whisper；
- 能量 VAD 对音乐/噪声有限；
- 专有名词不保证 100% 正确；
- 默认模型不可用时明确失败，不自动切换。

## 11. 开发与测试

```bash
cd extension
npm install --cache ./.npm-cache
npm run typecheck
npm test
npm run build
```

相关测试：

- `tests/vad.test.ts`
- `tests/settings.test.ts`
- `tests/track-store.test.ts`
- `tests/wav.test.ts`

修改 `REALTIME_ASR` 时必须 bump `REALTIME_ASR_PROFILE`，旧 TrackRecord 会自动失效。
