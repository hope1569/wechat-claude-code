import type { CommandContext, CommandResult } from './router.js';
import { scanAllSkills, formatSkillList, findSkill, type SkillInfo } from '../claude/skill-scanner.js';

const HELP_TEXT = `可用命令：

  /help           显示帮助
  /clear          清除当前会话
  /cancel         中断当前执行（Ctrl+C 等效）
  /model <名称>   切换 Claude 模型
  /mode [模式]    查看或切换权限模式
  /status         查看当前会话状态
  /skills         列出已安装的 skill
  /<skill> [参数] 触发已安装的 skill

直接输入文字即可与 Claude Code 对话

权限模式说明：
  default      标准模式 — 危险操作询问确认
  acceptEdits  编辑模式 — 自动批准文件编辑
  plan         规划模式 — 仅规划不执行
  auto         自动模式 — 跳过所有权限审批`;

// 缓存 skill 列表，避免每次命令都扫描文件系统
let cachedSkills: SkillInfo[] | null = null;
let lastScanTime = 0;
const CACHE_TTL = 60_000; // 60秒

function getSkills(): SkillInfo[] {
  const now = Date.now();
  if (!cachedSkills || now - lastScanTime > CACHE_TTL) {
    cachedSkills = scanAllSkills();
    lastScanTime = now;
  }
  return cachedSkills;
}

/** 清除缓存，用于 /skills 命令强制刷新 */
export function invalidateSkillCache(): void {
  cachedSkills = null;
}

export function handleHelp(_args: string): CommandResult {
  return { reply: HELP_TEXT, handled: true };
}

export function handleClear(ctx: CommandContext): CommandResult {
  const newSession = ctx.clearSession();
  Object.assign(ctx.session, newSession);
  return { reply: '✅ 会话已清除，下次消息将开始新会话。', handled: true };
}

/**
 * Handle /cancel command (non-processing state).
 * During processing, /cancel is handled directly in main.ts with the interrupt signal.
 */
export function handleCancel(ctx: CommandContext): CommandResult {
  if (ctx.session.state === 'processing') {
    // This case is handled in main.ts with the actual interrupt signal.
    // Return a sentinel so main.ts knows to interrupt.
    return { handled: true, cancelRequested: true };
  }
  return { reply: '当前没有正在执行的任务。', handled: true };
}

export function handleModel(ctx: CommandContext, args: string): CommandResult {
  if (!args) {
    return { reply: '用法: /model <模型名称>\n例: /model claude-sonnet-4-6', handled: true };
  }
  ctx.updateSession({ model: args });
  return { reply: `✅ 模型已切换为: ${args}`, handled: true };
}

export function handleMode(ctx: CommandContext, args: string): CommandResult {
  const validModes = ['default', 'acceptEdits', 'plan', 'auto'] as const;

  if (!args) {
    const current = ctx.session.permissionMode || 'default';
    return {
      reply: `📋 当前权限模式: ${current}\n\n切换模式:\n  /mode default     — 标准模式，危险操作询问确认\n  /mode acceptEdits — 编辑模式，自动批准文件编辑\n  /mode plan        — 规划模式，仅规划不执行\n  /mode auto        — 自动模式，跳过所有权限审批`,
      handled: true,
    };
  }

  const mode = args.toLowerCase();
  if (!validModes.includes(mode as any)) {
    return { reply: `❌ 无效模式: ${mode}\n可用: default, acceptEdits, plan, auto`, handled: true };
  }

  ctx.updateSession({ permissionMode: mode as any });
  const modeNames: Record<string, string> = {
    default: '标准模式',
    acceptEdits: '编辑模式',
    plan: '规划模式',
    auto: '自动模式',
  };

  // Notify the persistent session to reconnect with the new mode
  ctx.onModeChange?.(mode as any);

  return { reply: `✅ 权限模式已切换为: ${mode} (${modeNames[mode]})`, handled: true };
}

export function handleStatus(ctx: CommandContext): CommandResult {
  const s = ctx.session;
  const modeNames: Record<string, string> = {
    default: '标准模式',
    acceptEdits: '编辑模式',
    plan: '规划模式',
    auto: '自动模式',
  };
  const mode = s.permissionMode || 'default';
  const lines = [
    '📊 会话状态',
    '',
    `工作目录: ${s.workingDirectory}`,
    `模型: ${s.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6'}`,
    `权限模式: ${mode} (${modeNames[mode] || mode})`,
    `会话ID: ${s.sdkSessionId ?? '无'}`,
    `状态: ${s.state}`,
  ];
  return { reply: lines.join('\n'), handled: true };
}

export function handleSkills(): CommandResult {
  invalidateSkillCache();
  const skills = getSkills();
  if (skills.length === 0) {
    return { reply: '未找到已安装的 skill。', handled: true };
  }
  const lines = skills.map(s => `/${s.name} — ${s.description}`);
  return { reply: `📋 已安装的 Skill (${skills.length}):\n\n${lines.join('\n')}`, handled: true };
}

export function handleUnknown(cmd: string, args: string): CommandResult {
  const skills = getSkills();
  const skill = findSkill(skills, cmd);

  if (skill) {
    const prompt = args ? `Use the ${skill.name} skill: ${args}` : `Use the ${skill.name} skill`;
    return { handled: true, claudePrompt: prompt };
  }

  return {
    handled: true,
    reply: `未找到 skill: ${cmd}\n输入 /skills 查看可用列表`,
  };
}
