# 日语实时/两遍翻译测试台

`lab.html` 是保留的手工测试页：用本地音频模拟 VOD，验证实时翻译、增量缓存、第二遍缓存读取和自动暂停。

它不替代扩展的真实 tabCapture 验证；真实视频请在实际视频页测试。

## 启动

```bash
cd tools/groq-test
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7897 node serve.mjs 8791
```

打开：

```text
http://127.0.0.1:8791/
```

根路径会加载 `lab.html`。

如果本机不需要代理：

```bash
node serve.mjs 8791
```

## 页面用法

1. 填 Groq Key 与 OpenCode Key；两者只存在当前标签页 `sessionStorage`；
2. 点“测试”确认连通；
3. 使用内置 55 秒日语示例，或上传音频；
4. 播放：第一次实时 ASR/翻译并写缓存；
5. 再次播放：当前时间有缓存直接显示；缺失部分实时补；
6. 可观察角标 `实时 / 缓存 x.xs`、中文覆盖、自动暂停卡片。

## 文件

```text
lab.html              测试页
lab.css               样式
lab.js                前端逻辑
sample-ja-55s.wav     55 秒日语示例
serve.mjs             静态服务 + Groq/OpenCode relay
```

## iframe fixtures

```text
iframe-same.html    同源 iframe
iframe-cross.html   跨域 iframe（127.0.0.1 vs localhost）
iframe-player.html  内嵌 video 占位页
iframe-two.html     两个 iframe，验证 active overlay 切换
```

用于验证扩展的 iframe 权限/注入/选中逻辑；没有真实媒体源。

## 说明

- `serve.mjs` 提供：
  - `/groq/openai/v1/*` → Groq；
  - `/opencode/chat/completions` → OpenCode Go；
- 测试页缓存用 `localStorage`，不是扩展的 IndexedDB；不能替代扩展缓存验证；
- 测试页只有音频元素，没有真实 video/duration；扩展的任意位置/seek/真实 tabCapture 需要在实际视频页验证；
- 不做直播、字幕轨、其他语言。
