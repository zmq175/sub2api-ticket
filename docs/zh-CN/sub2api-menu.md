# 把工单中心加入 sub2api

[English](../sub2api-menu.md) · sub2api-ticket 是非 sub2api 官方项目；它通过 sub2api 的自定义菜单接入，
不需要修改 sub2api。

## 添加菜单项

在 sub2api 管理后台打开**自定义菜单**设置，新增一项：

| 字段 | 值 |
| --- | --- |
| 名称 | 例如 `工单中心` / `Support tickets` |
| 可见范围 | **所有用户** |
| URL | 你的 `PUBLIC_URL`，例如 `https://tickets.example.com/` |

保存后刷新 sub2api，点击新菜单：工单中心会在 sub2api 里打开，并自动登录。

请设为**所有用户**可见，而不是仅管理员：所有人都要用它提交工单，而客服通常不是 sub2api 管理员。

## 嵌入是怎么工作的

- sub2api 在 iframe 里显示这个页面，并在 URL 上附带用户的登录令牌、用户 ID、sub2api 页面的地址和几个
  显示参数（`token`、`user_id`、`src_url`、`src_host`、`theme`、`lang`、`ui_mode=embedded`）。
- 应用会立即把令牌和用户 ID（`token`、`user_id`，以及 sub2api 的 `src_url` / `src_host`）从地址栏去掉；
  `theme`、`lang` 和 `ui_mode` 保留。应用把令牌交给自己的服务端，由服务端用 `SUB2API_BASE_URL/api/v1/user/profile`
  校验。令牌不会被保存，也不会写进日志。用户得到一个保存在当前标签页里的 12 小时会话（不用 Cookie，所以
  在 iframe 里拦截第三方 Cookie 的浏览器也没有问题）。
- 应用的响应头里有 `Content-Security-Policy: frame-ancestors <SUB2API_BASE_URL 的源>`：**只有你的 sub2api
  能嵌入它。** `SUB2API_BASE_URL` 的源（协议、主机和端口）必须与用户打开 sub2api 的地址完全一致。sub2api
  有多个访问地址时，只有配置的那个能正常嵌入。

## 客服入口

客服没有单独的菜单项。同一个菜单项对提交人显示 **我的工单**，客服和管理员还能看到 **工单队列**，管理员
还有各项设置。谁是客服或管理员在工单中心里设置（见[配置](configuration.md#谁是管理员)）。

喜欢在完整浏览器标签页里工作的客服，可以使用 sub2api 自定义页面上的"新标签页打开"链接：它同样带着令牌。

请告诉用户在哪里找到它，例如写在 sub2api 的联系方式或帮助页面里（"在 工单中心 提交工单"）。

## 常见问题

**菜单项打开是白屏。**

- 浏览器拒绝嵌入：控制台里有类似 "Refused to frame … because an ancestor violates … frame-ancestors" 的
  提示。`SUB2API_BASE_URL` 与打开 sub2api 的地址不一致（`http` 与 `https`、有没有 `www.`、端口不同）。改好
  变量后重启或重新部署。
- sub2api 是 `https`，而 `PUBLIC_URL` 是 `http`：浏览器会拦截混合内容。请让工单中心走 HTTPS。
- 应用前面的反向代理加了 `X-Frame-Options` 或自己的 `Content-Security-Policy`。请去掉（见
  [Node：反向代理](deploy/node.md#反向代理)）。
- 应用没有运行：直接打开 `PUBLIC_URL/healthz` 看看。

**"会话已过期，请刷新页面"。** 会话最长 12 小时。请刷新整个 sub2api 页面（不只是框架内），sub2api 会传入
新的令牌。用户在 sub2api 里的角色变化后也一样。

**直接打开地址时显示"无法登录"。** 本应用没有自己的登录页，请从 sub2api 的菜单项进入。"登录失败"并提示
"无法连接到站点"，说明服务端连不上 `SUB2API_BASE_URL`（请检查服务器或容器的出站访问）。

**为什么邮件里的链接直接打开工单中心，而不是 sub2api 里的页面？** sub2api 的自定义页面不会把自己地址上的
参数传给 iframe，所以链接没法指向 sub2api 里的某一张工单。因此邮件链接直接指向工单中心
（`PUBLIC_URL/t/<编号>?k=…`），带一个有效期 14 天、只对一张工单和一个收件人有效的签名访问码，打开后得到
只能访问这张工单的受限会话。页面上的 **在 … 中打开** 按钮（中间是你的站点名称）会回到 sub2api 做其他事情。管理员可以关闭这些链接，或者
一次吊销全部链接，见 [UPGRADING](../UPGRADING.md#邮件中的深链接)。
