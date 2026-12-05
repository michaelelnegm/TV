# TV Remote

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen)
![Platform](https://img.shields.io/badge/platform-Android%20%7C%20Windows%20%7C%20Linux-blue)
![Network](https://img.shields.io/badge/network-LAN%20only-orange)

[![Typing SVG](https://readme-typing-svg.demolab.com?font=Fira+Code&pause=1000&color=D9A441&width=435&lines=Control+your+TV+from+your+phone;LG+webOS+%E2%80%A2+Samsung+Tizen+%E2%80%A2+Roku;Zero+dependencies)](https://git.io/typing-svg)

![TV Remote](assets/banner.svg)

Control your smart TV from your phone or computer over your home Wi-Fi. No app install, no account, no dependencies — open a page in the browser and tap. Current version: **v1.2**.

## Features

- **LG webOS** — full control: keys, volume, apps, inputs, channels, screenshot, on-screen messages
- **Samsung Tizen (2016+)** and **Roku** — keys and apps
- Automatic TV discovery (SSDP + port scan) and one-time on-TV pairing
- Bilingual interface — Arabic / English toggle, saved per device
- Animated, touch-first remote UI that works offline on your LAN
- Zero dependencies — one Node.js file

## Quick Start

**Windows** (PowerShell)

```powershell
# Install Node.js from https://nodejs.org, then:
node server.js
```

**Linux**

```sh
# Install Node.js (e.g. sudo apt install nodejs), then:
node server.js
```

**Termux** (Android, from F-Droid)

```sh
pkg install nodejs -y
node server.js
```

Then open **http://localhost:8080** in any browser on the same Wi-Fi.

First run: tap **Find TV**, pick your TV, tap **Connect**, and press **Accept** on the TV itself when prompted. The pairing key is saved — approval is a one-time step.

## Security

LAN-only by design. The server has no password because every device on your home Wi-Fi is trusted. **Never port-forward it and never expose it to the internet** — anyone who can reach it can control your TV.

## Known limitations

- Screenshot, channel list, inputs, and on-screen messages work on **LG** only.
- Samsung and Roku drivers are written from their public protocols and untested on real hardware.
- Android TV / Google TV is not supported in this version.
- The server must keep running while you use the remote.
