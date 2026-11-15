# 龍成明仓 · 第二版

独立收货报价系统。包含微信小程序正式工程源码、网页管理后台和 Node.js／SQLite 报价服务。源码基线为 0.9.1（3e26851）。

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
