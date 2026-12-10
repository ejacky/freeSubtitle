# freeSubtitle Chrome 扩展（0.4.2）

把在线视频的**日语语音**翻译成简体中文字幕。只支持可重放 VOD；不做字幕轨、直播、本地模型或其他语言。

## 使用

1. 安装/加载 `extension/dist`；
2. 打开设置，填写 **Groq** Key；翻译服务自动选择（**DeepL 优先，不可用自动切 OpenCode Go**），填 DeepL 或 OpenCode Go 任一 Key 即可；分别测试；
3. 勾选隐私同意；
4. 打开有日语语音的视频，点扩展 → **开始翻译**；
5. 从当前播放位置开始，边播边出中文字幕并写入缓存；
6. 同一视频再次播放时，当前时间已有缓存会立即显示；complete 直接缓存播放，partial 从当前位置补缺失（不回溯）。

## 行为

- 默认“中文为主”：翻译中显示原文，中文完成后隐藏原文；
- 字幕默认避开播放器控件，可调透明度；
- 可拖动字幕把手，按站点记住位置；
- Popup 没有模式选择；
- 第一遍 ASR 原文先上屏，翻译完成更新中文；
- 不做自动暂停：字幕落后时继续播放，只影响字幕及时性；
- 用户手动暂停会暂停/恢复音频捕获；
- 第二遍 complete 0 请求；partial 会调用 API，可能需再次播放补完；
- 识别固定为实时优先：Whisper Turbo / 8 秒分段；
- 只支持日语 → 简体中文。

缓存机制见 [cache.md](docs/cache.md)，完整产品行为见 [product.md](docs/product.md)，Whisper 切段见 [whisper-segmentation.md](docs/whisper-segmentation.md)，实时/缓存实现见 [realtime-cache.md](docs/realtime-cache.md)，排查见 [troubleshooting.md](docs/troubleshooting.md)。

## 开发

```bash
cd extension
npm install --cache ./.npm-cache
npm run typecheck
npm test
npm run build
```

加载 `extension/dist`。当前版本不兼容旧设置/字幕缓存；升级后设置回默认，旧字幕轨道不复用。已有 Key 通常保留；缺 Key 会提示。

## 已知限制

- 只支持有明确时长、可 seek 的 VOD；直播/DRM 不支持；
- 从当前播放位置开始，不重置位置；
- 翻译自动选择：DeepL Free Key 以 `:fx` 结尾、有每月字符额度；额度/网络不可用时会自动改用 OpenCode Go（如果填了 Key）；
- 0.4.0：ASR 与翻译解耦、停止时保留尾段、后台补全缓存；旧字幕缓存（timelineVersion 仍有效）不需要重新生成；
- 0.4.1：翻译服务自动选择（DeepL 优先，不可用自动切换 OpenCode Go），设置页不再需要选择翻译服务；
- 0.4.2：移除「字幕落后自动暂停一次」及相关设置/页面卡片；设置页「播放」说明卡片一并移除；
- OpenCode Go 非编码流量可能限流；
- 字幕落后时不自动暂停，实时字幕可能滞后于画面；
- 不生成 zip；发布按 AGENTS.md 打 tag。
