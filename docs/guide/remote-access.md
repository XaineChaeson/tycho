# 部署拓扑与远程访问（公网服务器 / Tailscale / 反向隧道）

默认情况下，Tycho 只监听本机回环地址 `127.0.0.1:8787`。根据你的网络条件，Tycho 原生支持四种部署拓扑，从单机试用到 24×7 公网多机编排无缝切换。

## 方案速选

| 方案 | 适用场景 | 需要公网服务器？ | 手机 PWA / 跨网节点 |
| --- | --- | :---: | :---: |
| **方案 1：公网云服务器 / VPS 直接部署（推荐主力）** | 24×7 在线中枢，连接办公 PC、家用 Mac、云端 GPU 与手机 | 是（任意 1 核 Linux VPS） | ✅ 原生 HTTPS 随时连 |
| **方案 2：Tailscale / WireGuard / 局域网直连** | 零公网暴露的私有组网或可信内网 | 否 | ✅ 组网内直接连 |
| **方案 3：NAT 反向隧道门牌（SSH / WSS :443）** | 主机必须留在公司内网或家用 NAS（无公网 IP） | 是（仅作轻量转发） | ✅ 零入站端口穿透 |

---

## 方案 1：公网云服务器 / VPS 直接部署（推荐 24×7 方案）

将 Tycho 主机直接部署在一台带公网 IP 和域名的 Linux 云服务器（如 Ubuntu / Debian）上，所有工作站、笔记本和手机均作为客户端/节点接入。

### 第 1 步：在云主机以普通用户安装并设为后台常驻

> [!IMPORTANT]
> 请使用普通 Linux 用户（如 `ubuntu`、`lighthouse` 等），**不要使用 `root`**。

```bash
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
tycho service install           # 装为 systemd 用户服务，默认监听 127.0.0.1:8787
loginctl enable-linger "$USER"  # 确保退出 SSH 后服务 24×7 常驻
tycho status                    # 确认状态为「正在运行」
```

### 第 2 步：在可信通道初始化控制台

在自己的电脑开一个终端，保持 SSH 转发运行（把 `user@your-host` 换成云主机账号）：

```bash
ssh -N -L 127.0.0.1:18788:127.0.0.1:8787 user@your-host
```

在云主机运行 `tycho open --print`，在本地浏览器打开链接，把地址开头换成 `http://127.0.0.1:18788`，保留登录片段并点「进入」。保持这台已登录设备可用。

1. 打开「系统 → 连接与渠道 → 远程接入」，将 `http.publicUrl` 设为自己的 HTTPS 地址（例如 `https://tycho.example.com`）。
2. 将 `http.reverseProxyPort` 设为 `8789`（示例空闲端口），保存。保留 `http.host` 的回环地址和原管理端口。SSH 门牌另用 `gateway.localPort`。
3. 在云主机执行 `tycho stop && tycho service start`，运行 `tycho doctor` 核对实际监听。

### 第 3 步：配置同机 Nginx HTTPS 入口

将域名解析到云主机，放行 HTTP/HTTPS。在 Debian/Ubuntu 上可用下列命令为新域名签发证书，然后将下面两个 server 块保存到 `/etc/nginx/conf.d/tycho.conf`。请把示例域名替换为自己的域名。已有 Nginx 站点时可复用其证书和续期方式。

```bash
sudo apt-get install nginx certbot python3-certbot-nginx
sudo certbot certonly --nginx -d tycho.example.com
```

Nginx 把流量转到刚启用的专用对外回环监听。内部管理端口 8787 只供可信连接。

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name tycho.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name tycho.example.com;

    ssl_certificate     /etc/letsencrypt/live/tycho.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/tycho.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8789;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;   # SSE 实时流必需
        proxy_cache off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        client_max_body_size 0;
    }
}
```

`client_max_body_size 0;` 将大小检查交给 Tycho Host。需要给代理设上限时，使用至少 `16m`。其他前置代理也应允许至少 16 MiB 的请求体。Nginx 默认的 `1m` 会拦截大于 1 MiB 的截图并返回 413。[Nginx 指令参考](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)

Tycho Host 限制常规 API 请求体为 1 MiB、单张图片为 10 MiB、单个文件为 15 MiB。JSON 格式的项目文件上传请求体最多 16 MiB，包含文件内容和元数据。

重载配置：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

### 第 4 步：用已登录设备放行新浏览器

从新浏览器打开 `https://tycho.example.com/login`，选择「在这台设备上登录」，保留显示六位码的等待页。在第 2 步的已登录控制台打开「系统 → 设备与安全」，输入六位码，核对设备并选择放行期限。新浏览器自动进入控制台后即可关闭临时 SSH 转发。

### 第 5 步：从任意网络接入你的执行机器与多端客户端

- **接入你的 Windows / macOS / Linux 工作机**：
  ```bash
  # 在工作机安装 Tycho 后执行：
  tycho node join --to https://tycho.example.com
  ```
  在已登录的控制台左下角点击 **「放行」** 输入屏幕上的 6 位验证码；成功后执行 `tycho node service install` 设为开机自启。
- **云主机自身也可以兼任执行节点**：在云主机上再执行一次 `tycho node join --to http://127.0.0.1:8787 && tycho node service install`。
- **手机与桌面端**：用手机 Safari / Chrome 打开 `https://tycho.example.com` 安装为全屏 PWA，或下载 3.6 MB 桌面壳填入该域名即可（详见 [客户端指南](../clients.md)）。

---

常驻直连节点默认把授权的全局技能接到本机原生目录。共享 HOME 可用 `--home-projection none` 保持用户管理，适用技能仍可随轮次读取。

## 方案 2：Tailscale / WireGuard 或局域网直连

在主机登录控制台，使用「系统」顶部的搜索框定位以下两个设置。

1. **监听地址（`http.host`）**：改为 `0.0.0.0`（确保主机防火墙仅放行局域网或 Tailscale 网卡）。
2. **对外地址（`http.publicUrl`）**：填组网地址，例如 `https://my-host.tailnet.ts.net` 或 `http://192.168.1.10:8787`（不带路径）。
3. 重启主机服务（`tycho stop && tycho service start`）。
4. 其他设备打开对外地址，点击 **「在这台设备上登录」** 获取 6 位码并在已登录设备放行即可。

---

## 方案 3：NAT 反向隧道门牌（主机留在内网，零入站端口）

当主机必须跑在公司内网工作站或家用 NAS（无公网 IP、无法直连）时，可借一台轻量公网中转机做「门牌」，主机主动外连建立加密隧道，**主机侧零入站端口**。

> [!TIP]
> **公司防火墙封锁 22 端口怎么办？** Tycho 内置了基于 RFC 6455 的 **SSH-over-WebSocket (`:443`) 桥接器**（`service/gateway-ws-bridge.ts`），支持直接走 `443` TLS 端口或穿透公司 `HTTPS_PROXY` 代理，同时完整保留 OpenSSH `authorized_keys` 最小权限边界。

### 1. 公网中转机配置专用受限 SSH 用户

在 `/etc/ssh/sshd_config` 追加并重载（`sudo sshd -t && sudo systemctl reload sshd`）：

```text
Match User tycho-gw
    AuthenticationMethods publickey
    AllowTcpForwarding remote
    AllowStreamLocalForwarding no
    MaxSessions 0
    ClientAliveInterval 15
    ClientAliveCountMax 2
```

### 2. 主机生成专用私钥并在中转机锁定监听端口

在主机运行 `ssh-keygen -t ed25519 -f ~/.tycho/gateway_ed25519 -N ""`，将 `.pub` 内容写入中转机 `~tycho-gw/.ssh/authorized_keys` 并加上最小权限限制：

```text
restrict,port-forwarding,permitlisten="127.0.0.1:18787" ssh-ed25519 AAAA... tycho-host
```

中转机 Nginx 按方案 1 配置，仅将 `proxy_pass` 改为 `http://127.0.0.1:18787;`。

### 3. 在控制台启用门牌

1. **「系统 → 连接与渠道 → 远程接入」**：`http.publicUrl` 设为 `https://tycho.example.com`（监听地址保持 `127.0.0.1`）。
2. **「系统 → 连接与渠道 → 远程接入」**：填入私钥路径 `gateway.keyFile`、`gateway.remotePort` (`18787`)、`gateway.localPort` (`8788`)，最后填 `gateway.ssh`（`tycho-gw@your-relay`）并保存（无需重启服务）。
3. **成功标志**：运行 `tycho doctor` 看到门牌状态为 **已连接**。

### 误改配置把自己锁在外面怎么办？

SSH 登录主机运行 `tycho open --print` 取本机回环链接；若主机无浏览器，在本地电脑做一次临时端口转发后打开：

```bash
ssh -N -L 127.0.0.1:18788:127.0.0.1:8787 user@your-host
```

把链接前缀换成 `http://127.0.0.1:18788` 登录后即可恢复配置。
