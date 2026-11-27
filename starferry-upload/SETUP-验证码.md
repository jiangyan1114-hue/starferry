# 验证码说明

注册和找回密码只用**邮箱验证码**（手机号验证已经去掉）。

## 发信服务

二选一，在 Cloudflare 后台 relay-auth → Settings → Variables and Secrets 里设置（Secret 类型），改完要重新发布一次才生效。

| 服务 | 需要的设置 | 说明 |
|---|---|---|
| Brevo（当前在用） | `BREVO_API_KEY`、`MAIL_FROM` | 只要验证一个发件邮箱就能发给所有人，免费额度约每天 300 封 |
| Resend | `RESEND_API_KEY`、`MAIL_FROM` | 需要验证自己的域名才能发给别人 |

两个都配置时优先用 Brevo。`MAIL_FROM` 可以写成 `中转站 <你的邮箱>`，这样发件人显示「中转站」。

## 防刷限制

- 同一个邮箱 60 秒内只能获取一次
- 同一个 IP 每小时最多 8 封
- 全站每天最多 300 封（`DAILY_SEND_CAP` 可调）
- 验证码 5 分钟有效，最多输错 5 次
