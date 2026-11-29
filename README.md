# 龍成明仓 · 收货报价系统

| 端 | 源码版本 | 工程入口 |
| --- | --- | --- |
| 微信小程序 | 0.9.7 | [小程序源码](apps/miniprogram-shared/) |
| 网页管理后台及报价服务 | 0.9.7 | [网页后台](apps/quote-admin/)、[服务端入口](backend/quote-server.mjs) |
| 苹果管理后台 | 1.0.0（构建 6） | [Xcode 工程](apps/quote-admin-ios/LongchengQuoteAdmin.xcodeproj)、[运行说明](apps/quote-admin-ios/README.md) |

三端共用 34 个预设品牌。行情品牌按已发布型号数排序，同一型号的多个规格只计一次。暂无报价的品牌按当前设备或浏览器的选用次数排序。

## 本地运行

需要 Node.js 24 和 Git。本地开发模式只监听回环地址，使用隔离 SQLite 和虚构数据。微信身份及手机号核验使用开发夹具。

```sh
npm run dev
```

浏览器打开 `http://127.0.0.1:18943/admin/`。首次启动生成的随机后台登录凭据保存在本地忽略目录 `.local-data/quote-access-admin-runtime/web-admin-handoff.json`。

## 构建小程序

将 `release.config.example.json` 复制为 `release.config.local.json`。本地构建可填示例 AppID `wx0000000000000001`，正式构建应填自己的小程序 AppID 和正式 HTTPS 报价 API 地址。

```sh
npm run build:mini
```

在微信开发者工具导入 `.local-data/quote-tool-devtools`。正式候选包用 `npm run build:release` 构建，正式报价 API 路径为 `/quotes/api/v1`。由小程序管理方使用自己的账号上传。

## 验证与服务端打包

```sh
npm test
npm run test:mini
npm run package:server
```

服务端候选包只含报价服务、网页管理后台和 Docker 配置。Docker Compose 通过环境变量接收 HTTPS 来源、持久化数据卷、微信配置及服务端私有管理员配置文件。微信 AppSecret 和正式管理员配置仅部署到服务端。生产服务要求持久化业务库及已核验的管理员账号。
