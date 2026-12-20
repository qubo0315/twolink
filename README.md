# TwoLink · 双人聊天室

只服务两个人的私密聊天室：文字、语音通话、视频通话、传文件，房间硬限制 2 人。
一套代码，手机浏览器 / 电脑浏览器 / 装到桌面当 App 都能用。

---

## 一、本机先跑起来（30 秒）

双击 **`启动服务.bat`**，窗口里会打印：

```
本机访问：   http://localhost:3000
局域网访问： http://192.168.x.x:3000   ← 手机连同一个 Wi-Fi 时用这个
房间密码：   888888
```

浏览器打开 `http://localhost:3000`，密码 `888888` 就能进。

> 房间密码在 `.env` 里改（`ACCESS_CODE`），改完重启服务生效。

## 二、让手机也能用（重要）

**局域网 IP 只能聊天，不能视频/语音。** 因为浏览器规定：只有 `https` 或 `localhost` 才允许调用摄像头麦克风，`http://192.168.x.x` 会被直接禁用，端到端加密同理。

所以手机要用 https 地址。两种办法：

### 办法 A：临时对外（不用注册，最快）

双击 **`启动穿透.bat`**（保持窗口不关），窗口里会出现一行：

```
https://xxxx-xxxx.trycloudflare.com
```

把这个链接发给对方，两个人都能用到完整功能（音视频、加密、传文件）。
关掉窗口链接就失效，重新运行会换一个新链接。

> 如果提示 `429`，说明 Cloudflare 对这个网络的免登录隧道做了限流，等十几分钟再试，或者直接用办法 B 部署到 Render。
> `_tools\cloudflared.exe` 若被误删，重新下载：<https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe>

### 办法 B：永久在线（推荐，见第三节）

## 三、部署到免费服务器（7×24 在线）

推荐 **Render** 免费套餐，支持 WebSocket，绑 GitHub 后每次改代码自动重新部署。

1. 把整个项目（不含 `node_modules`、`_tools`）上传到一个 GitHub 仓库
   - 网页上传即可：New repository → upload an existing file → 把文件拖进去
2. 打开 <https://render.com> → 注册（GitHub 账号一键登录）
3. **New → Web Service** → 选刚建的仓库
4. 填三项，其余默认：
   - Runtime：`Node`
   - Build Command：`npm install`
   - Start Command：`node server.js`
5. **Create Web Service**，等 2~3 分钟，拿到 `https://xxxx.onrender.com`

**必须配的环境变量**（Render → Environment）：

| 变量名 | 说明 | 示例 |
| --- | --- | --- |
| `ACCESS_CODE` | 进房间的密码，务必改 | `wo-de-mi-ma` |
| `MAX_FILE_MB` | 单文件上限 | `50` |

免费套餐的两个已知限制：
- **15 分钟没人访问会休眠**，下次打开要等 20~30 秒唤醒，属正常现象
- **服务重启后内存里的聊天记录和文件会清空**（文件最长留 6 小时）。要永久保存需要另接数据库/对象存储

## 四、端到端加密（可选）

登录页第三栏「端到端暗号」两边填**同一个暗号**，就会开启：

- 文字、图片、文件都在浏览器本地加密后才上传，**服务器和托管平台只能看到密文**
  （实测：服务端消息体里只有 `enc` 字段，没有 `text`；文件也是加密后的字节流）
- 音视频本身走 WebRTC 的 DTLS-SRTP，天然加密，不经服务器
- 暗号**不会**发给服务器，服务器也无法帮你找回

要注意的代价：
- 换设备 / 清浏览器缓存后，要用同一个暗号重新进入才能解密历史，否则只显示「🔒 无法解密」
- 暗号泄露 = 全部内容泄露，没有找回机制
- 房间密码（防止陌生人进门）和暗号（加密内容）是两回事，建议设置成不同的值

不想折腾就留空，只走 https 传输加密。

## 五、新消息提醒

| 场景 | 表现 |
| --- | --- |
| 页面开着（含切到其他标签页） | 提示音 + 标题变成「(1) 新消息」 |
| 页面关掉 | 收不到（网页版的物理限制） |
| 想要手机响铃 | 见下面两种补法 |

**补法 1：装到桌面（PWA）**
手机浏览器打开链接 → 菜单 → 「添加到主屏幕」。之后有独立图标、全屏无地址栏，安卓还能收到系统通知。

**补法 2：飞书/钉钉群机器人兜底（最稳）**
在 `.env`（或 Render 环境变量）里填 `NOTIFY_WEBHOOK`：

```
NOTIFY_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx
```

对方不在线时，服务器会把「谁发了什么（加密消息只提示有消息）」推到群里，手机必响。

## 六、通话打不通怎么办（TURN）

音视频默认是两端 P2P 直连，同一个 Wi-Fi 或网络宽松时没问题。
如果一方用 4G/5G、另一方在公司网络，运营商 NAT 严格时可能连不上。

去 <https://www.metered.ca/stun-turn> 或 Cloudflare 申请免费 TURN，然后把三项填进 `.env`：

```
TURN_URL=turn:标准域名:3478,turns:标准域名:5349
TURN_USER=用户名
TURN_PASS=密码
```

重启服务即可，通话会自动改走中继。

## 七、文件说明

```
TwoLink/
├─ 启动服务.bat        ← 双击启动
├─ server.js           ← 服务端（静态页面 + WebSocket 信令 + 文件中转 + 2 人限制）
├─ .env                ← 你的配置（密码、上限、TURN、webhook）
├─ public/
│   ├─ index.html      ← 界面
│   ├─ app.js          ← 前端逻辑（加密、通话、文件、提醒）
│   ├─ style.css
│   ├─ sw.js           ← 离线缓存，配合 PWA
│   ├─ manifest.webmanifest
│   └─ icon-192.png / icon-512.png
└─ package.json
```

## 八、常见问题

**Q：第三个人能进来吗？**
不能。第二个之外连上会被直接拒绝并提示「房间已满」。

**Q：聊天记录存在哪？**
服务器内存，重启即清空，最多保留最近 300 条。需要永久保存要接数据库。

**Q：能改成多人房间吗？**
可以。`server.js` 里 `MAX_PEERS = 2` 改成想要的数字；但多人通话需要换成 SFU 架构，不是改个数字能解决的。

**Q：手机上能装成 App 吗？**
能，见第五节「添加到主屏幕」。想要真正的 apk 安装包，可以用 Capacitor 把这套网页壳打包，安卓可直接安装，iPhone 需要 99 美元/年的开发者账号签名。
