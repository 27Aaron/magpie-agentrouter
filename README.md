# magpie-agentrouter

magpie / OpenCode 的 [AgentRouter](https://agentrouter.org) 插件。provider id 是 `agentrouter`，接口地址 `https://agentrouter.org`。

## 安装

```sh
magpie plugin add https://github.com/27Aaron/magpie-agentrouter
magpie plugin login agentrouter
```

`magpie` 不在 `PATH` 里时，用 `/Applications/magpie.app/Contents/MacOS/magpie`。本地目录也可以：`magpie plugin add <path>`。

## 登录

两种方式：

- **API Key**：粘贴 `sk-` Key。能调模型，能看这把 Key 的消耗，不能签到，也看不到账号余额。
- **邮箱 / 用户名 + 密码**：站点账号。能签到，余额是账号余额。只有邮箱和密码也能登录，Key 可以让插件自己取。

第二种依次问：

1. 账号（邮箱或用户名）。
2. 密码。
3. 模型 API Key 从哪里来：
   - **自动获取**：用账号下名为 `magpie` 的令牌，没有就创建一个（永不过期、不单独限额，花的是账号余额）。保存前会拿它请求一次 `/v1/models`，被拒绝就不保存。
   - **手动填写**：粘贴站点「令牌」页的 Key。

凭据记在 magpie 的 `plugin-auth.json`，密码是明文。不要提交到仓库，不要发到聊天里。

GitHub、LinuxDO 登录的账号：先在站点绑定邮箱，再用「忘记密码」设置一个密码。这是社区项目的说法，我没有验证。插件不做 OAuth 自动登录，那需要 GitHub 的 `user_session` Cookie，权限太高。也读不出账号已有的系统访问令牌：取它的接口会重置旧令牌，可能弄坏你正在用的其它工具，所以不调用。

## 签到

AgentRouter 没有签到接口。每日 $25 在站点账号**登录时**发放，站点 FAQ 写的是「需要退出后重新登陆才会到账」。浏览器里已经登录就不会再触发，所以要用插件的，得自己每天退出再登录一次。

插件每次签到都重新登录，读登录响应里的 `checked_in`：`true` 记为签到成功，`false` 记为今天已签。在 magpie 里开启 AgentRouter 的每日签到后，magpie 每个北京日问一次，失败的当天会再试。

签到结果后面附账号余额。`checked_in` 的含义有争议：站点前端在它为 `true` 时提示「签到成功，新增额度已到账」，但个别社区项目报告它恒为 `true`，或者含义相反。以余额为准。

只有 API Key 的登录不能签到，会提示改用账号密码重新登录。

## 已知限制

- **只在 magpie 里验证过**。账号密码登录按 magpie 的插件契约实现，对照的是它的宿主源码。OpenCode 会忽略余额和签到，它怎么渲染登录时的选项也没验证。
- **人机验证**。站点前面有阿里云 WAF，按 IP 信誉挑战。家庭和办公网络一般直接放行；机房 IP（GitHub Actions、VPS）会收到滑块页面。插件不绕过，签到结果记为 `captcha`，等你在浏览器里通过验证后点「立即签到」。
- **登录频率**。站点限制登录次数，上游 New API 的默认是 20 分钟 20 次。登录时建立的会话留在内存里给余额读取用，每个账号各留一份，不会每次都登录。
- **会话不落盘**。会话只在内存里，站点不再认它时自动用存下的密码重新登录。magpie 重启后第一次读余额会登录一次，那一次也算一次签到。
- **密码被拒会要求重新登录**。站点拒绝账号密码时，签到和余额读取都告诉 magpie 这个登录失效了。站点限流、超时、人机验证这类没走到账号的失败不算，当天会再试。
- **同一个站点账号只有一行**。重新登录同一个账号（换了 Key 也一样）会替换原来那一行，按站点用户 ID 识别。
- **`checked_in` 的含义有争议**，见上一节。
- **只有一个站点**。备份域名 `ps.air-outer.com` 没有做，会话和域名绑定，不能混用。

## 模型

模型名是 `agentrouter/<id>`。插件不预置模型，也不保留 models.dev 里同名的旧目录。在供应商页面点「获取模型」之后才请求 `GET /v1/models`，列表只留这次返回的 id。没登录，或这次没拉到，列表为空。

`gpt-*` 走 Responses，请求头按 Codex 标识；Claude 走 Anthropic Messages，请求头按 Claude Code 标识。网关只认这几个客户端的 User-Agent。
