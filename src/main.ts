import { createInterface } from 'node:readline';
import process from 'node:process';
import { exec, execSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

import { WeChatApi } from './wechat/api.js';
import { saveAccount, loadLatestAccount, type AccountData } from './wechat/accounts.js';
import { startQrLogin, waitForQrScan } from './wechat/login.js';
import { createMonitor, type MonitorCallbacks } from './wechat/monitor.js';
import { createSender } from './wechat/send.js';
import { downloadImage, extractText, extractFirstImageUrl, extractFirstVoiceText } from './wechat/media.js';
import { createSessionStore, type Session } from './session.js';
import { createPermissionBroker } from './permission.js';
import { routeCommand, type CommandContext, type CommandResult } from './commands/router.js';
import { PersistentClaudeSession, type SessionQueryOptions } from './claude/persistent-session.js';
import { loadConfig, saveConfig } from './config.js';
import { logger } from './logger.js';
import { MessageType, type WeixinMessage, type GetUpdatesResp } from './wechat/types.js';
import { loadSyncBuf, saveSyncBuf } from './wechat/sync-buf.js';
import type { McpStdioServerConfig } from '@anthropic-ai/claude-agent-sdk';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_MESSAGE_LENGTH = 2048;

// ── MCP server config loader ──

const CLAUDE_SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');

/** Load MCP server configurations from user's Claude settings.json */
function loadUserMcpServers(): Record<string, McpStdioServerConfig> | undefined {
  try {
    const raw = readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8');
    const settings = JSON.parse(raw);
    const servers = settings.mcpServers;
    if (!servers || typeof servers !== 'object' || Object.keys(servers).length === 0) {
      return undefined;
    }
    logger.info('Loaded MCP servers from user settings', { servers: Object.keys(servers) });
    return servers as Record<string, McpStdioServerConfig>;
  } catch (err) {
    logger.debug('Could not load MCP servers from settings', { error: String(err) });
    return undefined;
  }
}

// ── DeepSeek Balance Checker ──

async function getBalanceInfo(): Promise<string> {
  try {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) return '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const resp = await fetch('https://api.deepseek.com/user/balance', {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return '';
    const data = await resp.json() as any;
    const cny = data.balance_infos?.find((b: any) => b.currency === 'CNY');
    if (cny?.total_balance) {
      return `💰 余额: ¥${cny.total_balance}`;
    }
    return '';
  } catch {
    return '';
  }
}

function splitMessage(text: string, maxLen: number = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    // Try to split at a newline near the limit
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen * 0.3) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).replace(/^\n+/, '');
  }
  return chunks;
}

function promptUser(question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const display = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
    rl.question(display, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

function openPath(path: string): void {
  const p = platform();
  if (p === 'win32') {
    execSync(`start "" "${path}"`);
  } else if (p === 'darwin') {
    execSync(`open "${path}"`);
  } else {
    execSync(`xdg-open "${path}"`);
  }
}

async function runSetup(): Promise<void> {
  const DATA_DIR = join(homedir(), '.wechat-claude-code');
  mkdirSync(DATA_DIR, { recursive: true });
  const QR_PATH = join(DATA_DIR, 'qrcode.png');

  console.log('正在设置...\n');

  // Loop: generate QR → open image → poll for scan → handle expiry → repeat
  while (true) {
    const { qrcodeUrl, qrcodeId } = await startQrLogin();

    // Generate QR code as PNG image
    const QRCode = await import('qrcode');
    const pngData = await QRCode.toBuffer(qrcodeUrl, { type: 'png', width: 400, margin: 2 });
    writeFileSync(QR_PATH, pngData);

    // Open with system default viewer
    openPath(QR_PATH);
    console.log('已打开二维码图片，请用微信扫描：');
    console.log(`图片路径: ${QR_PATH}\n`);
    console.log('等待扫码绑定...');

    try {
      await waitForQrScan(qrcodeId);
      console.log('✅ 绑定成功!');
      break;
    } catch (err: any) {
      if (err.message?.includes('expired')) {
        console.log('⚠️ 二维码已过期，正在刷新...\n');
        continue;
      }
      throw err;
    }
  }

  // Clean up QR image
  try { unlinkSync(QR_PATH); } catch {}

  const workingDir = await promptUser('请输入工作目录', process.cwd());
  const config = loadConfig();
  config.workingDirectory = workingDir;
  saveConfig(config);

  console.log('运行 npm run daemon -- start 启动服务');
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

async function runDaemon(): Promise<void> {
  // ── Global error handlers ──
  // The SDK's ProcessTransport has a known race condition during process
  // startup where write() can throw before the transport is ready.
  // We catch these here instead of letting Node.js crash the process.
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    logger.warn('Unhandled rejection (suppressed to avoid crash)', { error: msg });
  });

  // uncaughtException: the SDK throws an Error (not a rejection) when
  // ProcessTransport.write() is called before the transport is ready.
  // This handler prevents the entire daemon from crashing on transient
  // startup races and API timeouts.
  process.on('uncaughtException', (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    const isTransient =
      msg.includes('ProcessTransport is not ready') ||
      msg.includes('timed out') ||
      msg.includes('fetch failed');
    if (isTransient) {
      logger.warn('Uncaught exception (transient, suppressed to avoid crash)', { error: msg });
    } else {
      // For non-transient errors, log and let the process exit so systemd
      // can restart us cleanly.
      logger.error('Uncaught exception (fatal)', { error: msg, stack: err instanceof Error ? err.stack : undefined });
      // Flush logs before exit
      setTimeout(() => process.exit(1), 500);
    }
  });

  // ── Singleton enforcement: kill existing instance if any ──
  const DATA_DIR = join(homedir(), '.wechat-claude-code');
  const PID_FILE = join(DATA_DIR, 'service.pid');
  mkdirSync(DATA_DIR, { recursive: true });

  if (existsSync(PID_FILE)) {
    const oldPidStr = readFileSync(PID_FILE, 'utf-8').trim();
    const oldPid = parseInt(oldPidStr, 10);
    if (!isNaN(oldPid)) {
      try {
        // Check if process is alive (kill 0 sends no signal, only checks existence)
        process.kill(oldPid, 0);
        logger.info(`Killing existing instance (PID: ${oldPid})`);
        process.kill(oldPid, 'SIGTERM');
        // Wait briefly for graceful shutdown
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(() => resolve(), 3_000);
          const check = () => {
            try {
              process.kill(oldPid, 0);
              // Still alive, keep checking
              setTimeout(check, 500);
            } catch {
              clearTimeout(timeout);
              resolve();
            }
          };
          setTimeout(check, 500);
        });
        // Force kill if still alive
        try {
          process.kill(oldPid, 0);
          process.kill(oldPid, 'SIGKILL');
          await new Promise((r) => setTimeout(r, 500));
        } catch { /* dead, good */ }
      } catch { /* process already dead, good */ }
    }
  }

  // Write our PID
  writeFileSync(PID_FILE, String(process.pid), 'utf-8');

  const config = loadConfig();
  const account = loadLatestAccount();

  if (!account) {
    console.error('未找到账号，请先运行 node dist/main.js setup');
    process.exit(1);
  }

  const api = new WeChatApi(account.botToken, account.baseUrl);
  const sessionStore = createSessionStore(config.workingDirectory);
  const session: Session = sessionStore.load(account.accountId);

  // Reset stale state from crash recovery (e.g., daemon killed while processing)
  if (session.state !== 'idle') {
    session.state = 'idle';
    sessionStore.save(account.accountId, session);
  }

  const sender = createSender(api, account.accountId);
  const sharedCtx = { lastContextToken: '' };
  const permissionBroker = createPermissionBroker(async () => {
    try {
      await sender.sendText(account.userId ?? '', sharedCtx.lastContextToken, '⏰ 权限请求超时，已自动拒绝。');
    } catch {}
  });

  // ── Load MCP servers from user settings ──
  const mcpServers = loadUserMcpServers();

  // ── Build system prompt append with user title ──
  const userTitle = config.userTitle || '冯董';
  const systemPromptAppend = `你正在通过微信与用户聊天。请称呼用户为"${userTitle}"。`;

  // ── Create the persistent Claude session (keeps process warm) ──
  const persistentSession = new PersistentClaudeSession({
    cwd: session.workingDirectory || config.workingDirectory,
    model: session.model,
    permissionMode: session.permissionMode ?? config.permissionMode,
    mcpServers,
    systemPromptAppend,
  });

  // The persistent session connects lazily on the first message.
  // This avoids the SDK's ProcessTransport race condition at startup.

  // ── Cancel signal for interrupting execution ──
  const cancelController = new AbortController();
  const cancelSignal = cancelController.signal;

  // -- Wire the monitor callbacks --

  const callbacks: MonitorCallbacks = {
    onMessage: async (msg: WeixinMessage) => {
      await handleMessage(msg, account, session, sessionStore, permissionBroker, sender, config, sharedCtx, api, persistentSession, cancelSignal);
    },
    onSessionExpired: () => {
      logger.warn('Session expired, will keep retrying...');
      console.error('⚠️ 微信会话已过期，请重新运行 setup 扫码绑定');
    },
  };

  const monitor = createMonitor(api, callbacks);

  // -- Graceful shutdown --

  function shutdown(): void {
    logger.info('Shutting down...');
    persistentSession.close();
    monitor.stop();
    try { unlinkSync(PID_FILE); } catch {}
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  logger.info('Daemon started', { accountId: account.accountId });
  console.log(`已启动 (账号: ${account.accountId})`);

  // ── Keepalive: periodically check Claude session health ──
  // When idle for extended periods, the Claude Code process can silently
  // die (OOM, network loss, etc.).  This background task detects that and
  // reconnects proactively before the next user message.
  const KEEPALIVE_INTERVAL = 300_000; // 5 minutes
  const keepaliveTimer = setInterval(async () => {
    if (!persistentSession.isConnected) {
      logger.info('Keepalive: session disconnected, reconnecting...');
      try {
        await persistentSession.connect();
        logger.info('Keepalive: reconnected successfully');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn('Keepalive: reconnection failed (will retry)', { error: msg });
      }
    } else {
      logger.debug('Keepalive: session healthy');
    }
  }, KEEPALIVE_INTERVAL);

  // ── Run monitor (blocks until shutdown) ──
  try {
    await monitor.run();
  } finally {
    clearInterval(keepaliveTimer);
  }
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

async function handleMessage(
  msg: WeixinMessage,
  account: AccountData,
  session: Session,
  sessionStore: ReturnType<typeof createSessionStore>,
  permissionBroker: ReturnType<typeof createPermissionBroker>,
  sender: ReturnType<typeof createSender>,
  config: ReturnType<typeof loadConfig>,
  sharedCtx: { lastContextToken: string },
  api: WeChatApi,
  persistentSession: PersistentClaudeSession,
  cancelSignal: AbortSignal,
): Promise<void> {
  // Filter: only user messages with required fields
  if (msg.message_type !== MessageType.USER) return;
  if (!msg.from_user_id || !msg.item_list) return;

  const contextToken = msg.context_token ?? '';
  const fromUserId = msg.from_user_id;
  sharedCtx.lastContextToken = contextToken;

  // Extract text and media from items
  const userText = extractTextFromItems(msg.item_list);
  const voiceText = extractFirstVoiceText(msg.item_list);
  const imageItem = extractFirstImageUrl(msg.item_list);

  // For voice messages with server-side transcription, use voice_text as input
  const finalText = userText || voiceText || '';

  // Concurrency guard: allow /cancel, /clear, /status, /help during processing
  // Block all other messages
  if (session.state === 'processing') {
    if (userText.startsWith('/cancel') || userText.startsWith('/stop')) {
      // ── Interrupt the current execution ──
      logger.info('User requested interrupt via /cancel');
      await persistentSession.interrupt();
      session.state = 'idle';
      sessionStore.save(account.accountId, session);
      await sender.sendText(fromUserId, contextToken, '🛑 已中断执行');
      return;
    }
    if (userText.startsWith('/status') || userText.startsWith('/help') || userText.startsWith('/clear')) {
      // Allowed through: /clear resets state, /status and /help are read-only
    } else {
      if (!userText.startsWith('/')) {
        await sender.sendText(fromUserId, contextToken, '⏳ 正在处理上一条消息，请稍后...');
      }
      return;
    }
  }

  // -- Permission state handling --

  if (session.state === 'waiting_permission') {
    const lower = userText.toLowerCase();
    if (lower === 'y' || lower === 'yes') {
      permissionBroker.resolvePermission(account.accountId, true);
      await sender.sendText(fromUserId, contextToken, '✅ 已允许');
    } else if (lower === 'n' || lower === 'no') {
      permissionBroker.resolvePermission(account.accountId, false);
      await sender.sendText(fromUserId, contextToken, '❌ 已拒绝');
    } else {
      await sender.sendText(fromUserId, contextToken, '正在等待权限审批，请回复 y 或 n。');
    }
    return;
  }

  // -- Command routing --

  if (userText.startsWith('/')) {
    const updateSession = (partial: Partial<Session>) => {
      Object.assign(session, partial);
      sessionStore.save(account.accountId, session);
    };

    const ctx: CommandContext = {
      accountId: account.accountId,
      session,
      updateSession,
      clearSession: () => sessionStore.clear(account.accountId),
      text: userText,
      onModeChange: async (mode: string) => {
        logger.info('Mode change requested, reconnecting persistent session', { mode });
        persistentSession.setPermissionMode(mode as any).catch((err: any) => {
          logger.error('Failed to reconnect after mode change', { error: String(err) });
        });
      },
    };

    const result: CommandResult = routeCommand(ctx);

    if (result.handled && result.cancelRequested) {
      // Shouldn't normally reach here since /cancel during processing
      // is handled above; but handle it just in case
      await persistentSession.interrupt();
      return;
    }

    if (result.handled && result.reply) {
      // For /status, append balance info
      if (userText.trim() === '/status' || userText.trim().startsWith('/status ')) {
        const balance = await getBalanceInfo();
        const reply = balance ? `${result.reply}\n${balance}` : result.reply;
        await sender.sendText(fromUserId, contextToken, reply);
      } else {
        await sender.sendText(fromUserId, contextToken, result.reply);
      }
      return;
    }

    if (result.handled && result.claudePrompt) {
      // Fall through to send the claudePrompt to Claude
      await sendToClaude(
        result.claudePrompt,
        imageItem,
        fromUserId,
        contextToken,
        account,
        session,
        sessionStore,
        permissionBroker,
        sender,
        config,
        api,
        persistentSession,
        cancelSignal,
      );
      return;
    }

    if (result.handled) {
      // Handled but no reply and no claudePrompt (shouldn't normally happen)
      return;
    }

    // Not handled, treat as normal message (fall through)
  }

  // -- Normal message -> Claude --

  if (!finalText && !imageItem) {
    await sender.sendText(fromUserId, contextToken, '暂不支持此类型消息，请发送文字、图片或语音');
    return;
  }

  // If it's a voice-only message, notify the user that we're processing it
  if (!userText && voiceText) {
    await sender.sendText(fromUserId, contextToken, `🎤 识别到语音: "${voiceText}"\n\n正在处理...`);
  }

  await sendToClaude(
    finalText,
    imageItem,
    fromUserId,
    contextToken,
    account,
    session,
    sessionStore,
    permissionBroker,
    sender,
    config,
    api,
    persistentSession,
    cancelSignal,
  );
}

function extractTextFromItems(items: NonNullable<WeixinMessage['item_list']>): string {
  return items.map((item) => extractText(item)).filter(Boolean).join('\n');
}

async function sendToClaude(
  userText: string,
  imageItem: ReturnType<typeof extractFirstImageUrl>,
  fromUserId: string,
  contextToken: string,
  account: AccountData,
  session: Session,
  sessionStore: ReturnType<typeof createSessionStore>,
  permissionBroker: ReturnType<typeof createPermissionBroker>,
  sender: ReturnType<typeof createSender>,
  config: ReturnType<typeof loadConfig>,
  api: WeChatApi,
  persistentSession: PersistentClaudeSession,
  cancelSignal?: AbortSignal,
): Promise<void> {
  // Set state to processing
  session.state = 'processing';
  sessionStore.save(account.accountId, session);

  try {
    // Download image if present
    let images: SessionQueryOptions['images'];
    if (imageItem) {
      const base64DataUri = await downloadImage(imageItem);
      if (base64DataUri) {
        // Convert data URI to the format Claude expects
        const matches = base64DataUri.match(/^data:([^;]+);base64,(.+)$/);
        if (matches) {
          images = [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: matches[1],
                data: matches[2],
              },
            },
          ];
        }
      }
    }

    // ── Streaming: send partial text to WeChat as it arrives ──
    const streamedText: string[] = [];
    const onText = async (text: string) => {
      streamedText.push(text);
      const chunks = splitMessage(text);
      for (const chunk of chunks) {
        try { await sender.sendText(fromUserId, contextToken, chunk); } catch {}
      }
    };

    // Track if user explicitly denied a permission this turn
    let permissionWasDenied = false;

    // ── Send message via the persistent session ──
    const result = await persistentSession.sendMessage({
      prompt: userText || '请分析这张图片',
      images,
      onText,
      signal: cancelSignal,
      onPermissionRequest: async (toolName: string, toolInput: string) => {
        // Set state to waiting_permission
        session.state = 'waiting_permission';
        sessionStore.save(account.accountId, session);

        // Create pending permission
        const permissionPromise = permissionBroker.createPending(
          account.accountId,
          toolName,
          toolInput,
        );

        // Send permission message to WeChat
        const perm = permissionBroker.getPending(account.accountId);
        if (perm) {
          const permMsg = permissionBroker.formatPendingMessage(perm);
          await sender.sendText(fromUserId, contextToken, permMsg);
        }

        // ── Poll messages while waiting for permission ──
        const abortCtrl = new AbortController();
        const pollTask = (async () => {
          while (!abortCtrl.signal.aborted) {
            await new Promise<void>((r) => {
              const t = setTimeout(r, 3_000);
              abortCtrl.signal.addEventListener('abort', () => {
                clearTimeout(t);
                r();
              }, { once: true });
            });
            if (abortCtrl.signal.aborted) return;
            try {
              const buf = loadSyncBuf();
              const resp: GetUpdatesResp = await api.getUpdates(
                buf || undefined,
                5_000,
              );
              if (resp.get_updates_buf) saveSyncBuf(resp.get_updates_buf);
              for (const msg of (resp.msgs ?? [])) {
                if (msg.message_type === MessageType.USER && msg.from_user_id && msg.item_list) {
                  const text = extractTextFromItems(msg.item_list).toLowerCase();
                  if (text === 'y' || text === 'yes') {
                    permissionBroker.resolvePermission(account.accountId, true);
                  } else if (text === 'n' || text === 'no') {
                    permissionBroker.resolvePermission(account.accountId, false);
                  }
                }
              }
            } catch { /* poll error — keep waiting */ }
          }
        })();

        let allowed: boolean;
        try { allowed = await permissionPromise; }
        finally { abortCtrl.abort(); try { await pollTask; } catch {} }

        if (!allowed) permissionWasDenied = true;

        // Reset state after permission resolved
        session.state = 'processing';
        sessionStore.save(account.accountId, session);

        return allowed;
      },
    });

    // Handle result
    if (result.interrupted) {
      // Already handled by /cancel handler — just clean up
    } else if (result.error) {
      if (!permissionWasDenied) {
        await sender.sendText(fromUserId, contextToken, `⚠️ 错误: ${result.error}`);
      }
    } else if (result.text) {
      const alreadySent = streamedText.join('');
      const remaining = result.text.slice(alreadySent.length).trim();
      if (remaining) {
        const chunks = splitMessage(remaining);
        for (const chunk of chunks) {
          await sender.sendText(fromUserId, contextToken, chunk);
        }
      }
    } else {
      await sender.sendText(fromUserId, contextToken, '(Claude 返回了空响应)');
    }

    session.state = 'idle';
    sessionStore.save(account.accountId, session);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('Error in sendToClaude', { error: errorMsg });
    await sender.sendText(fromUserId, contextToken, `⚠️ 处理消息时出错: ${errorMsg}`);

    // Reset state
    session.state = 'idle';
    sessionStore.save(account.accountId, session);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const command = process.argv[2];

if (command === 'setup') {
  runSetup().catch((err) => {
    console.error('设置失败:', err);
    process.exit(1);
  });
} else {
  // 'start' or no argument
  runDaemon().catch((err) => {
    console.error('启动失败:', err);
    process.exit(1);
  });
}
