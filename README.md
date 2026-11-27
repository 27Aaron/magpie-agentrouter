# magpie-agentrouter

magpie / OpenCode 的 [AgentRouter](https://agentrouter.org) 插件。用 API Key 调 `https://agentrouter.org`，provider id 是 `agentrouter`。

## 安装

```sh
magpie plugin add https://github.com/27Aaron/magpie-agentrouter
magpie plugin login agentrouter
```

`magpie` 不在 `PATH` 里时，用 `/Applications/magpie.app/Contents/MacOS/magpie`。本地目录也可以：`magpie plugin add <path>`。

登录时粘贴 `sk-` Key。Key 记在 magpie 的 `plugin-auth.json`，不要提交到仓库。登录只有这一种，没有 GitHub、密码或站点访问令牌。

模型名是 `agentrouter/<id>`。插件不预置模型，也不保留 models.dev 里同名的旧目录。在供应商页面点「获取模型」之后才请求 `GET /v1/models`，列表只留这次返回的 id。没登录，或这次没拉到，列表为空。

