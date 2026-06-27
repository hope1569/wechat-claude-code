import type { Session } from '../session.js';
import { findSkill } from '../claude/skill-scanner.js';
import { logger } from '../logger.js';
import { handleHelp, handleClear, handleCancel, handleModel, handleMode, handleStatus, handleSkills, handleUnknown } from './handlers.js';

export interface CommandContext {
  accountId: string;
  session: Session;
  updateSession: (partial: Partial<Session>) => void;
  clearSession: () => Session;
  text: string;
  /** Called when the permission mode is changed via /mode command */
  onModeChange?: (mode: string) => Promise<void>;
}

export interface CommandResult {
  reply?: string;
  handled: boolean;
  claudePrompt?: string; // If set, this text should be sent to Claude
  cancelRequested?: boolean; // If set, the current execution should be cancelled
}

/**
 * Parse and dispatch a slash command.
 *
 * Supported commands:
 *   /help     - Show help text with all available commands
 *   /clear    - Clear the current session
 *   /cancel   - Interrupt the current execution
 *   /model <name> - Update the session model
 *   /mode [mode]  - View or change permission mode (default|acceptEdits|plan|auto)
 *   /status   - Show current session info
 *   /skills   - List all installed skills
 *   /<skill>  - Invoke a skill by name (args are forwarded to Claude)
 */
export function routeCommand(ctx: CommandContext): CommandResult {
  const text = ctx.text.trim();

  if (!text.startsWith('/')) {
    return { handled: false };
  }

  const spaceIdx = text.indexOf(' ');
  const cmd = (spaceIdx === -1 ? text.slice(1) : text.slice(1, spaceIdx)).toLowerCase();
  const args = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

  logger.info(`Slash command: /${cmd} ${args}`.trimEnd());

  switch (cmd) {
    case 'help':
      return handleHelp(args);
    case 'clear':
      return handleClear(ctx);
    case 'cancel':
    case 'stop':
      return handleCancel(ctx);
    case 'model':
      return handleModel(ctx, args);
    case 'mode':
      return handleMode(ctx, args);
    case 'status':
      return handleStatus(ctx);
    case 'skills':
      return handleSkills();
    default:
      return handleUnknown(cmd, args);
  }
}
