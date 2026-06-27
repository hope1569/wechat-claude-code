import {
  query,
  type SDKMessage,
  type SDKAssistantMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type Options,
  type CanUseTool,
  type PermissionResult,
  type Query as SDKQuery,
  type McpStdioServerConfig,
} from "@anthropic-ai/claude-agent-sdk";
import { logger } from "../logger.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const TIMEOUT_SENTINEL = Symbol("MSG_TIMEOUT");
const INTERRUPT_SENTINEL = Symbol("MSG_INTERRUPT");

export interface SessionQueryOptions {
  prompt: string;
  images?: Array<{
    type: "image";
    source: { type: "base64"; media_type: string; data: string };
  }>;
  onText?: (text: string) => Promise<void>;
  onPermissionRequest?: (toolName: string, toolInput: string) => Promise<boolean>;
  /** Optional signal for interrupting this query */
  signal?: AbortSignal;
}

export interface SessionQueryResult {
  text: string;
  error?: string;
  interrupted?: boolean;
}

// ---------------------------------------------------------------------------
// Blocking Stream (AsyncIterable + AsyncIterator, single-consumer)
// Same pattern as the SDK's internal Stream class — not exported.
// ---------------------------------------------------------------------------

class InputStream implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private readResolve: ((value: IteratorResult<SDKUserMessage>) => void) | null = null;
  private isDone = false;
  private started = false;

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    if (this.started) {
      throw new Error("InputStream can only be iterated once");
    }
    this.started = true;
    return this;
  }

  // Public because it's part of the AsyncIterator interface
  next(): Promise<IteratorResult<SDKUserMessage>> {
    if (this.queue.length > 0) {
      return Promise.resolve({ done: false, value: this.queue.shift()! });
    }
    if (this.isDone) {
      return Promise.resolve({ done: true, value: undefined as any });
    }
    return new Promise((resolve) => {
      this.readResolve = resolve;
    });
  }

  enqueue(value: SDKUserMessage): void {
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = null;
      resolve({ done: false, value });
    } else {
      this.queue.push(value);
    }
  }

  done(): void {
    this.isDone = true;
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = null;
      resolve({ done: true, value: undefined as any });
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent Claude Session
//
// Keeps the Claude Code CLI process alive across multiple queries by using
// a blocking InputStream as the prompt source.  streamInput() inside the SDK
// blocks on the stream between turns, so the child process stays warm.
// ---------------------------------------------------------------------------

export interface PersistentSessionConfig {
  cwd: string;
  model?: string;
  permissionMode?: "default" | "acceptEdits" | "plan" | "auto";
  /** MCP server configurations to pass to the SDK */
  mcpServers?: Record<string, McpStdioServerConfig>;
  /** Optional text appended to the default Claude Code system prompt */
  systemPromptAppend?: string;
}

export class PersistentClaudeSession {
  private inputStream: InputStream | null = null;
  private queryIterator: AsyncIterator<SDKMessage> | null = null;
  private queryObj: SDKQuery | null = null;
  private sessionConfig: PersistentSessionConfig;
  private connected = false;
  private connectPromise: Promise<void> | null = null;

  /**
   * Permission handler for the *current* query turn.
   * Set before each sendMessage call so the canUseTool callback
   * routes to the correct per-message handler.
   */
  private currentPermissionHandler: ((toolName: string, toolInput: string) => Promise<boolean>) | null = null;

  constructor(config: PersistentSessionConfig) {
    this.sessionConfig = config;
  }

  /** Interrupt the current query execution (Ctrl+C equivalent). */
  async interrupt(): Promise<void> {
    logger.info("Interrupting current session");
    try {
      if (this.queryObj) {
        await this.queryObj.interrupt();
      }
    } catch (err) {
      logger.warn("Interrupt error (non-fatal)", { error: String(err) });
    }
    this.inputStream?.done();
    this.connected = false;
    this.queryIterator = null;
    this.queryObj = null;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Start (or restart) the Claude Code process with retry. */
  async connect(maxRetries: number = 3): Promise<void> {
    // Deduplicate concurrent connect calls
    if (this.connectPromise) return this.connectPromise;

    const attempt = (n: number): Promise<void> => {
      this.connectPromise = this._connect();
      return this.connectPromise.finally(() => { this.connectPromise = null; });
    };

    let lastErr: Error | undefined;
    for (let i = 0; i < maxRetries; i++) {
      try {
        await attempt(i);
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        const msg = lastErr.message;
        // Don't retry on auth/config errors
        if (msg.includes('permission') || msg.includes('auth') || msg.includes('config')) {
          logger.error('Non-retryable connect error', { error: msg });
          throw lastErr;
        }
        logger.warn(`Connect attempt ${i + 1}/${maxRetries} failed`, { error: msg });
        if (i < maxRetries - 1) {
          await this._delay(1000 * (i + 1)); // linear backoff: 1s, 2s, 3s
        }
      }
    }
    throw lastErr ?? new Error('Connect failed after retries');
  }

  private async _connect(): Promise<void> {
    // Clean up any previous session
    this.inputStream?.done();
    this.inputStream = null;
    this.queryIterator = null;
    this.connected = false;

    logger.info("Connecting persistent Claude session", this.sessionConfig);

    const canUseTool: CanUseTool = async (
      toolName: string,
      input: Record<string, unknown>,
    ): Promise<PermissionResult> => {
      // Auto mode: bypass ALL permission checks at the bridge level.
      // This avoids relying on SDK's "bypassPermissions" which requires
      // a compatible Claude Code CLI version.
      if (this.sessionConfig.permissionMode === "auto") {
        logger.debug("Auto mode — allowing tool without prompt", { toolName });
        return { behavior: "allow", updatedInput: input };
      }

      const handler = this.currentPermissionHandler;
      if (!handler) {
        logger.warn("Permission request with no handler — auto-denying", { toolName });
        return { behavior: "deny", message: "Permission handler not available", interrupt: true };
      }
      const inputStr = JSON.stringify(input);
      logger.info("Permission request from SDK", { toolName });
      try {
        const allowed = await handler(toolName, inputStr);
        if (allowed) {
          return { behavior: "allow", updatedInput: input };
        }
        return { behavior: "deny", message: "Permission denied by user.", interrupt: true };
      } catch (err) {
        logger.error("Permission handler error", { toolName, err });
        return { behavior: "deny", message: "Permission check failed.", interrupt: true };
      }
    };

    const sdkOptions: Options = {
      cwd: this.sessionConfig.cwd,
      // Use "acceptEdits" as the baseline SDK permission mode (works with
      // all CLI versions). Permission bypass for "auto" mode is handled in
      // canUseTool above, not via SDK's "bypassPermissions" (which the
      // current Claude Code CLI does not support yet).
      permissionMode: this.sessionConfig.permissionMode === "auto"
        ? "acceptEdits"
        : (this.sessionConfig.permissionMode ?? "acceptEdits"),
      model: this.sessionConfig.model,
      settingSources: ["user", "project"],
      canUseTool,
      // Forward env so ANTHROPIC_AUTH_TOKEN etc reach the child process
      env: {
        ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
        ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
        ANTHROPIC_CUSTOM_HEADERS: process.env.ANTHROPIC_CUSTOM_HEADERS,
      },
    };

    // Pass MCP server configs if provided
    if (this.sessionConfig.mcpServers && Object.keys(this.sessionConfig.mcpServers).length > 0) {
      (sdkOptions as any).mcpServers = this.sessionConfig.mcpServers;
    }

    // Append to system prompt if configured
    if (this.sessionConfig.systemPromptAppend) {
      sdkOptions.systemPrompt = {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append: this.sessionConfig.systemPromptAppend,
      };
    }

    this.inputStream = new InputStream();

    // query() spawns the Claude Code process. It can throw if the
    // ProcessTransport isn't ready yet — we catch and retry in sendMessage().
    let result: SDKQuery;
    try {
      result = query({ prompt: this.inputStream, options: sdkOptions }) as unknown as SDKQuery;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Failed to create query", { error: msg });
      throw err;
    }

    this.queryObj = result;
    this.queryIterator = result[Symbol.asyncIterator]();
    this.connected = true;
    logger.info("Persistent Claude session connected");
  }

  /**
   * Send a message and stream the response.
   * Auto-connects on first use and reconnects if the session dies.
   */
  async sendMessage(options: SessionQueryOptions): Promise<SessionQueryResult> {
    // Ensure connected
    if (!this.connected || !this.inputStream || !this.queryIterator) {
      try {
        await this.connect();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Failed to connect session", { error: msg });
        return { text: "", error: `无法连接到 Claude Code: ${msg}` };
      }
    }

    return this._sendMessage(options);
  }

  private async _sendMessage(options: SessionQueryOptions): Promise<SessionQueryResult> {
    const { prompt, images, onText, onPermissionRequest, signal } = options;

    // Wire up the per-turn permission handler
    this.currentPermissionHandler = onPermissionRequest ?? null;

    // Build the SDK user message
    const contentBlocks: Array<{
      type: string;
      text?: string;
      source?: { type: "base64"; media_type: string; data: string };
    }> = [{ type: "text", text: prompt }];

    if (images?.length) {
      for (const img of images) {
        contentBlocks.push({ type: "image", source: img.source });
      }
    }

    const userMessage: SDKUserMessage = {
      type: "user",
      session_id: "",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: contentBlocks,
      },
    };

    // Enqueue — this unblocks streamInput() which sends it to the CLI process
    this.inputStream!.enqueue(userMessage);

    // Read SDK messages until we get a result for this turn
    const textParts: string[] = [];
    let errorMessage: string | undefined;

    try {
      while (this.queryIterator) {
        // ── Check for interrupt/abort signal ──
        if (signal?.aborted) {
          this.connected = false;
          errorMessage = "User cancelled";
          logger.info("Session query interrupted by user");
          break;
        }

        // ── Timed next() — protects against process silently dying ──
        // The SDK process can crash without triggering an iterator "done",
        // causing queryIterator.next() to hang forever.  We race it
        // against a timeout so the caller doesn't block indefinitely.
        const MSG_TIMEOUT = 60 * 1_000; // 60 seconds — session dead? fail fast so user can retry
        const result = await Promise.race([
          this.queryIterator.next(),
          this._delay(MSG_TIMEOUT).then(() => TIMEOUT_SENTINEL),
        ]);

        if (result === TIMEOUT_SENTINEL) {
          this.connected = false;
          errorMessage = "Claude 响应超时（5分钟），请重试";
          logger.warn("Session query timed out, marking disconnected");
          break;
        }

        const { value, done } = result as IteratorResult<SDKMessage>;
        if (done) {
          // Iterator ended unexpectedly — process probably crashed.
          // Mark disconnected so next call reconnects.
          this.connected = false;
          errorMessage = "Session ended unexpectedly";
          logger.error("Session iterator ended — process may have crashed");
          break;
        }

        switch (value.type) {
          case "assistant": {
            const text = extractText(value as SDKAssistantMessage);
            if (text) {
              textParts.push(text);
              await onText?.(text);
            }
            break;
          }
          case "result": {
            const rm = value as SDKResultMessage;
            if (rm.subtype === "success" && "result" in rm) {
              if (rm.result) {
                const combined = textParts.join("");
                if (!combined.includes(rm.result)) {
                  textParts.push(rm.result);
                  await onText?.(rm.result);
                }
              }
            } else if ("errors" in rm && rm.errors.length > 0) {
              errorMessage = rm.errors.join("; ");
              logger.error("SDK returned error result", { errors: rm.errors });
              // Force disconnect on SDK errors so next message creates a fresh session.
              // Without this, the SDK's internal iterator stays in a broken state
              // and subsequent queryIterator.next() calls hang for 60s (timeout).
              this.connected = false;
              this.inputStream?.done();
            }
            // Result message signals end of this turn
            break;
          }
          case "system": {
            logger.debug("SDK system message", {
              subtype: (value as { subtype?: string }).subtype,
            });
            break;
          }
          default:
            // tool_progress, auth_status, stream_event — ignore
            break;
        }

        // Turn complete
        if (value.type === "result") break;
      }
    } catch (err: unknown) {
      this.connected = false;
      errorMessage = err instanceof Error ? err.message : String(err);
      logger.error("Session query threw", { error: errorMessage });
    }

    const fullText = textParts.join("\n").trim();
    const wasInterrupted = signal?.aborted || errorMessage === "User cancelled";
    return { text: fullText, error: errorMessage, interrupted: wasInterrupted };
  }

  /** Promise that resolves after `ms` milliseconds. */
  private _delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Gracefully shut down the session and CLI process. */
  close(): void {
    logger.info("Closing persistent Claude session");
    this.inputStream?.done();
    this.connected = false;
  }

  /**
   * Update the permission mode and reconnect the session.
   * Used when the user switches modes via /mode command.
   */
  async setPermissionMode(mode: "default" | "acceptEdits" | "plan" | "auto"): Promise<void> {
    logger.info("Updating permission mode", { mode });
    this.sessionConfig.permissionMode = mode;
    this.close();
    // Reset connect promise so next connect() call creates a fresh connection
    this.connectPromise = null;
    await this.connect();
    logger.info("Permission mode updated and session reconnected", { mode });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractText(msg: SDKAssistantMessage): string {
  const content = msg.message?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block.type === "text")
    .map((block: any) => (block.text as string) ?? "")
    .join("");
}
