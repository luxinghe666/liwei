# 龍成明仓管理 · iOS

用 SwiftUI 开发的独立 iPhone / iPad 管理员 App，最低支持 iOS / iPadOS 17。使用网页后台的管理员账号和权限，连接 `https://api.longcheng.vip`。App 内保存报价、审核用户或发布草稿会直接更新正式数据。

1.0.0（构建 4）沿用 1.0.0（构建 1）的系统原生界面，仅增加登录会话保存、前台恢复核验和失败重试。报价、草稿箱、用户管理及设置页面保持原样。

- 报价：按已发布型号数排序品牌，查看紧凑报价卡，新增、编辑、查看历史和移入草稿箱。
- 草稿箱：分页浏览草稿，查看历史并恢复发布。
- 用户管理：在「用户审核」处理申请和权限，查看审批历史。在「近期活跃」查看近期访问情况。
- 管理：采销信息、操作日志、活跃统计设置、登录凭据和管理员管理。页面按服务器权限显示。

用 Xcode 打开 `LongchengQuoteAdmin.xcodeproj`，选择 `LongchengQuoteAdmin` 和一台 iPhone 模拟器后点击运行。安装到实体 iPhone 时，在目标的 Signing & Capabilities 选择有权签署此 App 的 Apple 开发团队，再选择已连接的手机运行。

模拟器的命令行构建：

```sh
xcodebuild -project LongchengQuoteAdmin.xcodeproj \
  -scheme LongchengQuoteAdmin -configuration Debug \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath DerivedData/simulator CODE_SIGNING_ALLOWED=NO build
```

App 使用系统钥匙串保存管理员会话及其到期时间，重新打开时先由服务器核验身份再进入后台。密码和报价响应不持久保存。主动退出、账号停用及权限变更后的过期会话会失效。所有管理操作由现有服务器检查权限。
