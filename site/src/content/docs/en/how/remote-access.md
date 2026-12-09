---
title: "Approve a device over HTTPS"
description: "Use one trusted browser to set up the public origin and approve a device. Keep the internal management listener on loopback."
---

Use one trusted browser to set up the public origin and approve a device. Keep the internal management listener on loopback.

<span id="step-bootstrap"></span>

## Sign in over a trusted connection

On the host use `tycho open --print`. For a remote host, keep the tunnel below open on your computer. In the generated link replace only the origin with `http://127.0.0.1:18788` and keep the login fragment private. Keep the signed-in browser available.

```sh
ssh -N -L 127.0.0.1:18788:127.0.0.1:8787 user@your-host
```

<span id="step-proxy"></span>

## Configure the reverse proxy

In System → Connections & channels → Remote access set http.publicUrl to your public HTTPS origin and http.reverseProxyPort to an unused port such as 8789. Save, run tycho stop and tycho service start, then check tycho doctor. Terminate TLS on same-host Nginx. Forward to 127.0.0.1:8789, overwrite X-Forwarded-For with the client address and turn proxy buffering off for streaming.

<span id="step-device"></span>

## Approve a device with its six-digit code

Open the public HTTPS URL in the new browser. In System → Devices and security on an already signed-in device, select the matching request and enter the six-digit code shown by the new browser. Leave the waiting page open until it enters the console. Node registration uses a separate request.

<span id="step-gateway"></span>

## Private networks and SSH gateways

For a private network restrict the listener and firewall to trusted peers. For a host behind NAT use the SSH gateway’s dedicated gateway.localPort. Maintain trusted local access while changing external settings.

[Look up listener defaults](/tycho/en/reference/settings/) · [Use a phone or desktop client](/tycho/en/how/clients/)

[NGINX / SSH · complete configuration (Chinese)](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/guide/remote-access.md)
