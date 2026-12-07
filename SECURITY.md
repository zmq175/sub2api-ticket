# Security policy

[English](#english) · [中文](#中文)

## English

sub2api-ticket is not an official sub2api project. This policy covers this repository only.

### Supported versions

Security fixes go into the **latest minor release** (currently 0.1.x). Please upgrade to it before
reporting; older versions do not get fixes.

### Reporting a vulnerability

**Report privately through GitHub:**
[Report a vulnerability](https://github.com/zmq175/sub2api-ticket/security/advisories/new)
(GitHub private vulnerability reporting). **Do not open a public issue, pull request or
discussion** for a security problem.

Please include the version, how you deploy it (Workers, Docker, Node; database and storage), the
steps to reproduce and what an attacker gains. Test against your own deployment.

### What to expect

- We confirm that we received the report **within 3 business days**.
- We send our assessment (accepted or not, severity) **within 7 days**.
- For **high and critical** issues we aim to release a fix **within 30 days**; others go into a
  regular release.
- We publish a GitHub security advisory with the fix and credit you, unless you prefer not to be
  named. Please keep the details private until then.

### Scope

In scope:

- signing in by token exchange with sub2api, sessions, and email link sessions;
- iframe embedding and the Content-Security-Policy;
- access across roles and owners: a requester seeing others' tickets, an agent reaching admin
  functions, a link session leaving its ticket, hidden tickets under the agent visibility setting;
- attachments: upload validation, signed file URLs, storage keys;
- email links and unsubscribe links;
- backups: download links, what an archive contains, and how restore parses archives;
- leaking tokens or secrets into logs, responses or URLs.

Out of scope:

- **sub2api itself**: report to the sub2api project
  ([Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api)).
- **Misconfiguration by the deployer**, for example a public bucket, a leaked `APP_SECRET`,
  `TRUST_PROXY=1` on an app clients can reach directly, a proxy that adds headers that weaken the
  CSP, or no rate limit in front of `/api/auth/exchange` (the docs ask for one).
- Denial of service by sheer volume, social engineering, and physical access.
- Vulnerabilities in dependencies with no way to exploit them through this app (report them
  upstream; dependencies are updated by Renovate).

### Security design in brief

- **The sub2api token is never stored.** The page removes it from the address bar at once, the
  server exchanges it once for its own 12-hour session and never logs it; on Workers, invocation
  logs are off and query strings are redacted. Sessions live in the browser tab, not in cookies.
- **`APP_SECRET`** is the root of all keys: separate keys derived from it sign sessions, email
  links, image URLs and backup download links, and encrypt the stored SMTP password, Resend API
  key, Turnstile secret key and sub2api admin API key. Rotating it signs everyone out and makes
  those stored secrets unreadable.
- **Backups contain personal data and the encrypted secrets.** They are not passphrase-protected;
  they are protected by the private bucket, admin-only access and download links valid for 5
  minutes, bound to the admin and checked again when used. Restoring the secrets needs the same
  `APP_SECRET`.
- Only the configured sub2api may embed the app (`frame-ancestors`); images are checked by their
  content, SVG is refused and metadata is stripped; every endpoint checks role and ownership;
  admin and agent actions are written to the audit log.

### Safe harbor

We will not pursue legal action against research done in good faith under this policy: test only
your own deployment or accounts, do not access, change or keep other people's data beyond what is
needed to show the problem, do not degrade the service for others, and give us reasonable time to
fix the problem before you disclose it.

## 中文

sub2api-ticket 是非 sub2api 官方项目。本政策只适用于本仓库。

### 支持的版本

安全修复只进入**最新的 minor 版本**（目前是 0.1.x）。报告前请先升级到该版本；更早的版本不再修复。

### 报告漏洞

**请通过 GitHub 私下报告：**
[报告漏洞](https://github.com/zmq175/sub2api-ticket/security/advisories/new)（GitHub 私有漏洞报告）。
**不要为安全问题开公开的 issue、pull request 或讨论。**

请写明版本、部署方式（Workers、Docker、Node；数据库和存储）、复现步骤，以及攻击者能得到什么。请在你自己
的部署上测试。

### 处理时限

- **3 个工作日内**确认收到报告。
- **7 天内**给出评估（是否接受、严重程度）。
- **高危和严重**问题的修复目标是 **30 天内**发布；其他问题随常规版本发布。
- 修复发布时我们会发布 GitHub 安全公告并致谢（你不希望署名的除外）。在此之前请不要公开细节。

### 范围

在范围内：

- 通过与 sub2api 交换令牌登录、会话，以及邮件链接会话；
- iframe 嵌入与 Content-Security-Policy；
- 跨角色、跨归属的越权：提交人看到别人的工单、客服用到管理员功能、链接会话越出它的工单、在客服可见范围
  设置下看到被隐藏的工单；
- 附件：上传校验、签名的文件地址、存储 key；
- 邮件链接和退订链接；
- 备份：下载链接、归档里包含什么、恢复时如何解析归档；
- 令牌或密钥泄露到日志、响应或 URL 中。

不在范围内：

- **sub2api 本身**：请向 sub2api 项目报告（[Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api)）。
- **部署者自己的错误配置**，例如公开的 bucket、泄露的 `APP_SECRET`、客户端能直接访问的应用上设置了
  `TRUST_PROXY=1`、代理添加了削弱 CSP 的头，或者没有在 `/api/auth/exchange` 前面加限流（文档要求加）。
- 纯靠流量的拒绝服务、社会工程、物理接触。
- 依赖库中无法通过本应用利用的漏洞（请向上游报告；依赖由 Renovate 自动升级）。

### 安全设计要点

- **sub2api 令牌不落地。** 页面立即把它从地址栏去掉，服务端只用它换一次自己的 12 小时会话，绝不写进日志；
  Workers 上关闭了调用日志并隐去查询字符串。会话保存在浏览器标签页里，不用 Cookie。
- **`APP_SECRET`** 是所有密钥的根：由它派生的不同密钥分别用于签名会话、邮件链接、图片地址和备份下载链接，
  以及加密保存的 SMTP 密码、Resend API Key、Turnstile 密钥和 sub2api 管理 API Key。更换它会让所有人退出
  登录，并让这些已保存的密钥无法解密。
- **备份包含个人信息和加密后的密钥。** 备份没有口令加密，保护它的是私有 bucket、仅管理员可访问，以及
  5 分钟有效、绑定管理员、使用时再次校验的下载链接。恢复这些密钥需要同一个 `APP_SECRET`。
- 只有配置的 sub2api 能嵌入本应用（`frame-ancestors`）；图片按内容校验，拒绝 SVG 并去除元数据；每个接口
  都检查角色和归属；管理员和客服的操作写入审计日志。

### 安全港声明

对于遵守本政策、出于善意的研究，我们不会追究法律责任：只测试你自己的部署或账号；除证明问题所必需的之外，
不访问、修改或保留他人的数据；不影响其他人使用服务；并在公开之前给我们合理的修复时间。
