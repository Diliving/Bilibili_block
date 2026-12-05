# B站屏蔽助手（Bilibili Block）

一个面向 Windows 的本地 B 站内容过滤器：在内置浏览器窗口中浏览 B 站，按关键词或正则隐藏视频卡片、UP 主、弹幕、评论、直播和广告。

项目地址：<https://github.com/Diliving/Bilibili_block>

> 本项目与哔哩哔哩（bilibili）官方无关联，仅是一个本地前端过滤器。

## 特点

- 关键词 / 正则规则，可分别作用于视频卡片、标题、UP 主、弹幕、评论、直播
- 视频卡片、番剧卡片、游戏卡片、用户视频卡片等常见内容模块
- 弹幕和评论过滤
- 默认不预置任何屏蔽词，规则完全由使用者添加
- 可一键隐藏全部直播推荐和广告卡片
- 隐藏视频页广告位、激励广告、首页浮动 UI
- 规则、白名单、设置保存在本地
- 面板使用 Shadow DOM，页面内管理，不需要安装浏览器扩展
- 不发送遥测数据，不访问 B 站账号接口

## 运行

`dist/` 中已经包含可直接运行的打包产物：

```text
dist/
  BilibiliBlock.exe
  Microsoft.Web.WebView2.Core.dll
  Microsoft.Web.WebView2.WinForms.dll
  WebView2Loader.dll
  app.ico
```

1. 双击 `BilibiliBlock.exe`。
2. 首次运行会打开 B 站；需要登录时在窗口内登录即可。
3. 点击右下角盾牌，或按 `Alt+B` 打开设置面板。
4. 添加自己的屏蔽词。

运行需要电脑已安装 **Microsoft Edge WebView2 Runtime**（Windows 10/11 通常已预装）。

用户数据保存在：

```text
%LOCALAPPDATA%\BilibiliBlock
```

## 默认行为

- 默认没有任何屏蔽词。
- 默认隐藏广告卡片、广告位和直播推荐卡片；可以在设置中关闭。
- 视频页的常见广告位、激励广告和首页浮动按钮会一并隐藏。
- 所有过滤都是本地 DOM 隐藏，不修改网络请求。

## 使用说明

### 添加规则

在“屏蔽词”页输入文字，选择：

- **关键词**：不区分大小写的包含匹配
- **正则**：支持 `/表达式/标志`，例如 `/示例词|另一个词/i`
- **作用范围**：视频卡片、全部位置、仅标题、仅 UP 主、仅弹幕、仅评论、仅直播

### 白名单

白名单中的内容不会被关键词规则隐藏；每行一条，支持正则。

### 面板

- `Alt+B` 开关面板
- 面板中的数据页支持 JSON 导入 / 导出
- 设置页可以切换隐藏方式：直接隐藏 / 模糊处理

## 从源码构建

项目不依赖前端框架，主要由一个 C# WinForms 外壳和一个用户脚本组成：

```text
src/
  BilibiliBlock.cs            WinForms + WebView2 宿主
  preset.js                   默认配置（默认 rules 为空）
  bilibili-blocker.user.js    过滤逻辑
assets/
  app.ico
dist/
  预编译产物和 WebView2 DLL
build.ps1                     重新构建 dist/BilibiliBlock.exe
```

重新构建：

1. 安装 .NET Framework 4.8（Windows 自带 `csc.exe` 即可）。
2. 确认 `dist/` 中有 WebView2 的 DLL 文件。
3. 在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

也可以手动编译：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe `
  /nologo /target:winexe /platform:x64 `
  /out:dist\BilibiliBlock.exe /win32icon:assets\app.ico `
  /r:dist\Microsoft.Web.WebView2.Core.dll `
  /r:dist\Microsoft.Web.WebView2.WinForms.dll `
  /resource:src\preset.js,preset.js `
  /resource:src\bilibili-blocker.user.js,bilibili-blocker.user.js `
  src\BilibiliBlock.cs
```

`WebView2Loader.dll` 必须和 `BilibiliBlock.exe` 放在同一目录。

WebView2 SDK 版本：`1.0.4370.26`（也可使用兼容的新版本 SDK）。

## 隐私

- 屏蔽词、白名单和设置只保存在本机 `%LOCALAPPDATA%\BilibiliBlock`。
- 项目不包含任何内置屏蔽词、账号信息或使用者数据。
- 过滤脚本不发起网络请求，不上传规则，不读取 B 站登录状态。
- 内置浏览器会加载 B 站页面本身，网络行为由 B 站页面决定。

## 已知限制

- 只支持 PC 网页版 B 站，不支持手机 App。
- B 站前端改版可能导致选择器失效；适配器集中在用户脚本顶部。
- 新版评论区部分内容位于 Shadow DOM，脚本会处理开放 Shadow DOM；若未来改为 closed shadow root 则无法读取。
- 弹幕以 DOM 渲染为主，Canvas/特殊弹幕无法保证。
- 没有广告标识的软广无法自动识别，需要添加关键词。

## 许可证

本项目代码采用 MIT License，详见 `LICENSE`。

WebView2 SDK/Runtime 等第三方组件遵循其各自许可，详见 `THIRD-PARTY-NOTICES.md`。

## 贡献

欢迎提交 issue 或 pull request，尤其是 B 站前端改版后的选择器修正。
