# 🤖 Bunny WA Bot — 24/7 Personal WhatsApp Assistant

A lightweight, fast, and multi-featured **WhatsApp Multi-Device Bot** built with `@whiskeysockets/baileys`, `ffmpeg`, and `yt-dlp`. Designed to run **24/7 on Koyeb** with **zero external databases** using Base64 session persistence.

---

## ✨ Key Features

- **📥 Media Downloaders:**
  - `.song` / `.yta` — YouTube MP3 Downloader with Top 5 Interactive Poll Selection
  - `.vdo` / `.ytv` — YouTube MP4 Video Downloader
  - `.fb` — Facebook Video & Reels Downloader
  - `.ig` / `.insta` — Instagram Reels, Posts & Carousel Downloader
  - `.tt` / `.tiktok` — Watermark-Free TikTok HD Downloader
- **🎨 Stickers & Media Tools:**
  - `.sticker` / `.s` — Convert Images & Short Videos/GIFs to WhatsApp Stickers
  - `.take <packname>` — Re-brand existing stickers with your own pack name
  - `.toimg` / `.photo` — Convert stickers back to images
  - `.mp3` / `.tomp3` — Extract MP3 audio from videos or voice notes
  - `.fulldp` — Set full uncropped profile pictures with blurred background
- **🛡️ Privacy & Automation (Sent to `LOG_NUMBER`):**
  - **Auto Status Saver** — Automatically saves statuses with interactive `Seen`, `Download`, and `Delete` poll controls
  - **Anti-Delete Logger** — Recovers deleted messages & media with sender details
  - **Anti-Edit Logger** — Tracks edited messages showing both original and edited text
  - **Auto View-Once Saver & `.vv`** — Unlocks View-Once photos, videos, and audio
- **⚙️ System & Group Utilities:**
  - `.menu`, `.ping`, `.sys`, `.session`, `.update`, `.jid`, `.tagall`, `.antilink`

---

## 🚀 How to Deploy 24/7 on Koyeb (No Database Needed)

### Step 1: Fork or Clone this Repository
1. Click **Fork** at the top-right of this repository (or push your own copy to GitHub).

### Step 2: Create a Service on Koyeb
1. Go to the **[Koyeb Dashboard](https://koyeb.com)** and sign in with GitHub.
2. Click **Create Service** ➔ Select **GitHub**.
3. Choose your **`Bunny`** repository (`main` branch).
4. Under **Builder**, select **Dockerfile** (make sure the port is set to **`8000`**).

### Step 3: Configure Environment Variables
Add the following **Environment Variables** in Koyeb before clicking Deploy:

| Variable Name | Required | Example Value | Description |
| :--- | :---: | :--- | :--- |
| `PHONE_NUMBER` | **Yes** | `94771234567` | Your main WhatsApp number (with country code, no `+` or spaces) to link the bot. |
| `LOG_NUMBER` | Optional | `94761234567` | Second WhatsApp number to receive saved statuses, deleted/edited logs, and view-once media. *(Defaults to your own chat if left blank)*. |
| `SESSION_BASE64` | **Yes** *(After 1st login)* | `eyJub2lzZUtle...` | Paste your Base64 session string here after first pairing so your login stays permanent across restarts. |
| `PORT` | Optional | `8000` | Server port for health checks (Koyeb sets this to `8000` automatically). |

### Step 4: Link WhatsApp & Save Permanent Session
1. Click **Deploy** on Koyeb and open **Runtime Logs**.
2. Wait for the **8-digit Pairing Code** to appear in the logs.
3. On your phone, open **WhatsApp ➔ Linked Devices ➔ Link a Device ➔ Link with phone number instead** and enter the code.
4. Once connected, send **`.session`** to any chat on WhatsApp.
5. Copy the long Base64 string sent by the bot, go to **Koyeb ➔ Settings ➔ Environment Variables**, add **`SESSION_BASE64`**, and click **Save & Redeploy**.

---

## 🔄 Keep Alive 24/7 (Prevent Sleep)
1. Copy your public Koyeb App URL (e.g., `https://koyeb.app`).
2. Create a free monitor on **[UptimeRobot](https://uptimerobot.com)** set to **HTTP(s)** pinging your URL every **5 minutes**.
