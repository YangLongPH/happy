/**
 * Pick the Claude Code config dir (CLAUDE_CONFIG_DIR) for a session the daemon
 * spawns or resumes.
 *
 * Why: one daemon serves several Claude accounts (one config dir each). The app
 * only sends a directory, so without this every session started from the phone
 * inherits the daemon's CLAUDE_CONFIG_DIR. The daemon runs an external command
 * that decides (by path, by quota, by which dir holds a resumed transcript):
 *   HAPPY_CLAUDE_CONFIG_DIR_CMD=<path>   run as `<path> <cwd> [<claude session id>]`,
 *                                        prints the config dir (absolute path)
 *
 * Any failure (unset, non-zero exit, timeout, relative path) returns undefined
 * and the session keeps the daemon's environment.
 */

import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '@/ui/logger';

const execFileAsync = promisify(execFile);

export async function resolveClaudeConfigDir(opts: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    claudeSessionId?: string;
    timeoutMs?: number;
}): Promise<string | undefined> {
    const cmd = opts.env.HAPPY_CLAUDE_CONFIG_DIR_CMD;
    if (!cmd) return undefined;
    const args = opts.claudeSessionId ? [opts.cwd, opts.claudeSessionId] : [opts.cwd];
    try {
        const { stdout } = await execFileAsync(cmd, args, {
            cwd: opts.cwd,
            env: opts.env,
            timeout: opts.timeoutMs ?? 20_000,
        });
        const dir = stdout.trim().split('\n').pop()?.trim() ?? '';
        if (!dir || !isAbsolute(dir)) {
            logger.debug(`[CLAUDE CONFIG DIR] ${cmd} printed no absolute path: '${dir}'`);
            return undefined;
        }
        logger.debug(`[CLAUDE CONFIG DIR] ${opts.cwd} → ${dir}`);
        return dir;
    } catch (error) {
        logger.debug(`[CLAUDE CONFIG DIR] ${cmd} failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}
