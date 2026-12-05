# 大冰的小屋直播录制台

标签 · [#大冰的小屋](https://github.com/guokeying432/dabingdexiaowu-live-recorder/labels?q=%E5%A4%A7%E5%86%B0%E7%9A%84%E5%B0%8F%E5%B1%8B)

录下直播画面和声音，把在线人数、弹幕和手动标记保存在同一条时间轴上。适合在直播结束后回看演出、定位精彩片段。

[打开 WorkBuddy 在线录制台](https://dabing-live-recorder.app.workbuddy.host/?sharecode=2BICOBYLHH#%E5%A4%A7%E5%86%B0%E7%9A%84%E5%B0%8F%E5%B1%8B) · 建议使用桌面版 Chrome。

## 在 Mac 上使用

[下载大冰的小屋直播录制台（Apple 芯片 Mac）](https://github.com/guokeying432/dabingdexiaowu-live-recorder/raw/refs/heads/main/%E5%A4%A7%E5%86%B0%E7%9A%84%E5%B0%8F%E5%B1%8B%E7%9B%B4%E6%92%AD%E5%BD%95%E5%88%B6%E5%8F%B0-macOS-arm64.zip)。解压后打开应用，在桌面版 Chrome 中点击「开始录制」，选择直播标签页并勾选「分享标签页音频」。桌面启动器需要可用的 Python 3。

1. 输入直播间名称，开启录制。录像每五分钟分段保存。
2. 在预览画面上框选在线人数或弹幕，检查截取的小图，再开启自动识别。存疑的读数会标记为「待核对」。
3. 直播中可点击「标记时刻」。点击「结束并保存」后，可导出 WebM 录像、CSV 和 JSON 时间轴。

## 网页版

网页应用位于 [web](./web/)。可将该目录完整部署在 HTTPS 静态网站，或者在本机运行：

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

在桌面 Chrome 打开 `http://127.0.0.1:8000/`。录像分段、时间轴和文字识别均在本机处理。意外关闭后，用同一浏览器配置重新访问同一地址，即可恢复已经写入的记录。清除网站数据会删除本机恢复副本。

本项目附带 Tesseract.js 识别组件和中英文模型。请仅录制有权保存的直播。
