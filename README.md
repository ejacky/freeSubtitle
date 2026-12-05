# freeSubtitle

网页视频日语语音 → 简体中文字幕。

## 当前实现

Chrome MV3 扩展在 [`extension/`](extension/README.md)：

- 抓取标签页音频，Groq Whisper 识别日语；
- OpenCode Go 翻译为简体中文；
- 第一遍实时显示并写入本地缓存；
- 同一视频再次播放时，当前时间有缓存直接显示，缺失窗口从当前位置补；
- 不做字幕轨、YouTube timedtext、直播、本地模型或其他语言。

快速开始：

```bash
cd extension
npm install --cache ./.npm-cache
npm run build
# chrome://extensions → 开发者模式 → 加载 extension/dist
```

安装、两个 Key、行为与限制见 [extension/README.md](extension/README.md)。

## 文档

- [产品行为：实时与缓存](extension/docs/product.md)
- [技术设计：实时与缓存](extension/docs/realtime-cache.md)
- [排查指南](extension/docs/troubleshooting.md)
- [缓存机制](extension/docs/cache.md)
- [架构](extension/docs/architecture.md)
- [隐私说明](extension/docs/privacy.md)
- [QA 清单](extension/docs/qa.md)
