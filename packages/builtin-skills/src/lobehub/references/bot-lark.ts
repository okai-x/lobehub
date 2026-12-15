const content = `# Lark Bot Setup Guide

Connect a Lark custom app bot to your agent. Lark is the international version of Feishu — setup is nearly identical.

**Developer Console:** https://open.larksuite.com/app

## Required Credentials

| Field | Required | Description |
|-------|----------|-------------|
| Application ID (App ID) | Yes | Your app's unique identifier |
| App Secret | Yes | App authentication secret |
| Verification Token | No | Validates webhook requests come from Lark |
| Encrypt Key | No | AES key for encrypting webhook payloads |

## Connection Modes

- **WebSocket** (recommended) — SDK maintains persistent connection; no public URL needed
- **Webhook** — Lark POSTs events to your public HTTPS URL

## Step-by-Step Setup

### Step 1: Create a Custom App

1. Go to https://open.larksuite.com/app and sign in with your Lark account
2. Click **"Create Custom App"**
3. Enter app name, description, and upload an icon
4. Click **"Create"**

### Step 2: Get App ID and App Secret

1. In the left sidebar, click **"Credentials"** (or **"Credentials & Basic Info"**)
2. Copy:
   - **App ID**
   - **App Secret** — click "Show" or "Copy" to reveal

### Step 3: Enable Bot Capability

1. In the left sidebar, go to **"Features"** → **"Bot"**
2. Enable the Bot feature
3. (Optional) Set a custom bot name

### Step 4: Configure Event Subscriptions

#### Option A: WebSocket (Recommended)

1. In the left sidebar, click **"Events & Callbacks"** → **"Event Configuration"**
2. Select **"Use long connection to receive events"** (WebSocket mode)
3. Under **"Add Events"**, add:
   - **im.message.receive_v1** — receive messages sent to the bot
   - **drive.notice.comment_add_v1** — receive \`@\`-mentions in cloud document, spreadsheet, and Base comments
4. Grant the required permission \`im:message\` when prompted
5. Click **"Save"**

#### Option B: Webhook Mode

1. Select **"Send callbacks to developer server"**
2. Enter your public HTTPS **Request URL**
3. Lark sends a \`challenge\` parameter for URL verification — your server must return it
4. Add the same events as above

### Step 5: Get Verification Token and Encrypt Key (Webhook Only)

1. In **"Events & Callbacks"** → **"Encryption Strategy"**
2. Copy:
   - **Verification Token**
   - **Encrypt Key** — generate one if not yet created

### Step 6: Add Required Permissions

1. In the left sidebar, click **"Permissions & Scopes"**
2. Add (or paste this list via **Batch Import**; it is what LobeHub calls with, and the channel's Connect tab checks the app against it after connecting):
   - \`im:message\` — send, reply, edit, recall, read and react to messages; download message files
   - \`im:message.p2p_msg:readonly\` — receive direct messages
   - \`im:message.group_at_msg:readonly\` — receive @bot mentions in groups
   - \`im:message.group_msg\` — "获取群组中所有消息", read **group** chat history (needed for \`readMessages\`; history reads in groups fail with \`230027 Permission denied\` without it) and receive group messages that do not @ the bot. Search Permissions & Scopes by that display name — the console does not match on the code. Do NOT confuse it with \`im:message.group_msg.include_bot:read\`
   - \`im:resource\` — upload images and files the bot sends
   - \`im:chat:readonly\` — read chat info and the member list
   - \`contact:contact.base:readonly\` and \`contact:user.base:readonly\` — resolve sender names
   - \`application:application:self_manage\` — find the app owner's Open ID for the channel form
   - \`docx:document:readonly\` — "View new docs", lets \`readDocument\` pull the text of docx documents shared into the chat. The document must ALSO be visible to the app: the owner adds the app as a collaborator (Share → add collaborator → search the app name), or the wiki space grants the app access
   - \`docs:document.comment:read\`, \`docs:document.comment:create\`, and \`docs:document.comment:update\` — read and reply to \`@\`-mentions in cloud document, spreadsheet, and Base comments (the bot must also have access to the file; grant edit access if it should modify data)
   - \`drive:drive.metadata:readonly\` — resolve the tenant-specific canonical URL and title for commented files
   - \`wiki:wiki:readonly\` — resolves a \`/wiki/\` link to the docx behind it
3. Scopes for your own tools that act as the bot (for example Bitable \`base:*\` scopes for \`lark-cli\`) are not needed by LobeHub: add them in the app, and list them under **Extra scopes** on the channel's Connect tab so the check covers them. Scopes that need review take effect only after a new app version is released

### Step 7: Publish the App

1. In the left sidebar, click **"App Release"** or **"Version Management"**
2. Create a new version with release notes
3. Submit for review — workspace admin approves in **Admin → Workplace → App Review**
4. Once approved, admin sets the availability range (all users or specific teams)
5. The bot becomes available to users in the workspace

### Step 8: Connect via CLI

\`\`\`bash
lh bot add -a <agentId> \\
  --platform lark \\
  --app-id <appId> \\
  --app-secret <appSecret>

# Optional: with webhook verification
lh bot add -a <agentId> \\
  --platform lark \\
  --app-id <appId> \\
  --app-secret <appSecret> \\
  --verification-token <token> \\
  --encrypt-key <key>

lh bot test <botId>
lh bot connect <botId>
\`\`\`

## Differences from Feishu

| Aspect | Feishu (Chinese) | Lark (International) |
|--------|-----------------|----------------------|
| Console URL | open.feishu.cn | open.larksuite.com |
| Data center | China (Beijing) | International (Singapore) |
| Language | Chinese UI | English UI |
| API compatibility | Same spec | Same spec |
| Publishing | Admin Console review | Admin → Workplace → App Review |

## Notes

- Lark and Feishu share the same API spec — the same event types, permission names, and bot capabilities apply
- \`im.message.receive_v1\` is the critical event for receiving messages
- Lark may send duplicate events — use \`message_id\` for deduplication, not \`event_id\`
- Lark does not render Markdown natively — use plain text or Lark's card message format
- Message deduplication: rate limit is 100 requests/minute per bot, 5 requests/second
`;

export default content;
