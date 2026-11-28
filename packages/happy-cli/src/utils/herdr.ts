/**
 * Spawn daemon sessions inside a herdr (https://herdr.dev) pane instead of a
 * detached background process.
 *
 * Why: a session started from the phone is otherwise a headless process. With
 * herdr the same process lives in a terminal tab, so on the computer you open
 * herdr, find the tab and press space twice to take over locally — no
 * `happy resume` (which starts a second process on the same Happy session).
 *
 * Opt-in through the daemon's own environment, so it works without the app
 * sending anything:
 *   HAPPY_SPAWN_IN=herdr          enable
 *   HAPPY_HERDR_WORKSPACE=<label> herdr workspace to put session tabs in
 *                                 (default "happy"; one per Happy profile)
 *   HAPPY_HERDR_BIN=<path>        herdr binary (default "herdr" from PATH)
 *
 * Any failure returns { success: false } so the caller falls back to the
 * regular detached spawn.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { logger } from '@/ui/logger';

const execFileAsync = promisify(execFile);

export interface HerdrSpawnConfig {
    bin: string;
    workspaceLabel: string;
}

export interface HerdrSpawnResult {
    success: boolean;
    pid?: number;
    paneId?: string;
    workspaceId?: string;
    error?: string;
}

/** Terminal-owned variables: keep the pane's own values, never the daemon's. */
const PANE_OWNED_ENV_KEYS = new Set([
    'TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
    'COLUMNS', 'LINES', 'TMUX', 'TMUX_PANE', 'PWD', 'OLDPWD', 'SHLVL', '_',
    // herdr injects the new pane's own caller context; the daemon's copy points
    // at whatever pane it was started from.
    'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID',
]);

/**
 * Markers of the Claude Code process the daemon may have been started from
 * (e.g. `happy daemon start` run by an agent's Bash tool). Inherited by the
 * session, CLAUDE_CODE_CHILD_SESSION makes Claude Code treat it as a child
 * and turn transcript saving off. Never forward them; unset them in the pane.
 */
export const PARENT_AGENT_ENV_KEYS = [
    'CLAUDECODE',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_EXECPATH',
    'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_AGENT_SDK_VERSION',
    'CLAUDE_PID',
    'CLAUDE_EFFORT',
] as const;
const PARENT_AGENT_ENV_KEY_SET = new Set<string>(PARENT_AGENT_ENV_KEYS);

export function getHerdrSpawnConfig(env: NodeJS.ProcessEnv = process.env): HerdrSpawnConfig | null {
    if (env.HAPPY_SPAWN_IN !== 'herdr') {
        return null;
    }
    return {
        bin: env.HAPPY_HERDR_BIN || 'herdr',
        workspaceLabel: env.HAPPY_HERDR_WORKSPACE || 'happy',
    };
}

/** POSIX single-quote escaping. */
export function shQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Launcher script typed into the pane as `exec sh <file>`: removes itself
 * (it may hold auth tokens), applies the session environment on top of the
 * pane's shell environment, unsets session-scoped keys not supplied for this
 * launch, then execs the Happy CLI so the pane process *is* the session.
 */
export function buildLauncherScript(opts: {
    argv: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    unsetKeys?: string[];
}): string {
    const lines = ['#!/bin/sh', 'rm -rf "$(dirname "$0")"'];
    for (const key of [...(opts.unsetKeys ?? []), ...PARENT_AGENT_ENV_KEYS]) {
        if (ENV_KEY_RE.test(key)) lines.push(`unset ${key}`);
    }
    for (const [key, value] of Object.entries(opts.env)) {
        if (value === undefined || !ENV_KEY_RE.test(key) || PANE_OWNED_ENV_KEYS.has(key)) continue;
        if (PARENT_AGENT_ENV_KEY_SET.has(key)) continue;
        lines.push(`export ${key}=${shQuote(value)}`);
    }
    lines.push(`cd ${shQuote(opts.cwd)} || exit 1`);
    lines.push(`exec ${opts.argv.map(shQuote).join(' ')}`);
    return lines.join('\n') + '\n';
}

async function herdr(config: HerdrSpawnConfig, args: string[]): Promise<any> {
    const { stdout } = await execFileAsync(config.bin, args, { timeout: 10_000 });
    // Some commands (e.g. `pane run`) print nothing on success.
    if (!stdout.trim()) return undefined;
    const parsed = JSON.parse(stdout);
    if (parsed?.error) {
        throw new Error(`herdr ${args.slice(0, 2).join(' ')}: ${JSON.stringify(parsed.error)}`);
    }
    return parsed?.result;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Find the workspace by label, or create it. Returns the pane to use. */
async function openPane(config: HerdrSpawnConfig, cwd: string, tabLabel: string): Promise<{ paneId: string; workspaceId: string }> {
    const list = await herdr(config, ['workspace', 'list']);
    const existing = (list?.workspaces ?? []).find((w: any) => w?.label === config.workspaceLabel);

    if (existing?.workspace_id) {
        const created = await herdr(config, [
            'tab', 'create', '--workspace', existing.workspace_id,
            '--cwd', cwd, '--label', tabLabel, '--no-focus',
        ]);
        const paneId = created?.root_pane?.pane_id;
        if (!paneId) throw new Error('herdr tab create returned no pane id');
        return { paneId, workspaceId: existing.workspace_id };
    }

    // New workspace: its first tab hosts this session.
    const created = await herdr(config, [
        'workspace', 'create', '--label', config.workspaceLabel, '--cwd', cwd, '--no-focus',
    ]);
    const paneId = created?.root_pane?.pane_id;
    const workspaceId = created?.workspace?.workspace_id;
    const tabId = created?.tab?.tab_id;
    if (!paneId || !workspaceId) throw new Error('herdr workspace create returned no pane id');
    if (tabId) {
        await herdr(config, ['tab', 'rename', tabId, tabLabel]).catch((error) => {
            logger.debug(`[HERDR] tab rename failed (ignored): ${error}`);
        });
    }
    return { paneId, workspaceId };
}

/** Wait until the pane's foreground process is the Happy CLI entrypoint. */
async function waitForPid(config: HerdrSpawnConfig, paneId: string, entrypoint: string, timeoutMs = 10_000): Promise<number | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const info = await herdr(config, ['pane', 'process-info', '--pane', paneId]);
            const procs: any[] = info?.process_info?.foreground_processes ?? [];
            const match = procs.find((p) => typeof p?.cmdline === 'string' && p.cmdline.includes(entrypoint));
            if (match?.pid) return Number(match.pid);
        } catch (error) {
            logger.debug(`[HERDR] process-info failed (retrying): ${error}`);
        }
        await sleep(250);
    }
    return undefined;
}

export async function spawnInHerdr(opts: {
    config: HerdrSpawnConfig;
    cwd: string;
    /** Full command: runtime, node flags, entrypoint, CLI args. */
    argv: string[];
    /** Path of the Happy CLI entrypoint, used to recognise the process. */
    entrypoint: string;
    env: NodeJS.ProcessEnv;
    unsetKeys?: string[];
    tabLabel?: string;
}): Promise<HerdrSpawnResult> {
    try {
        const tabLabel = opts.tabLabel || basename(opts.cwd) || 'happy';
        const { paneId, workspaceId } = await openPane(opts.config, opts.cwd, tabLabel);

        const dir = await mkdtemp(join(tmpdir(), 'happy-herdr-'));
        const script = join(dir, 'launch.sh');
        await writeFile(script, buildLauncherScript(opts), { mode: 0o600 });

        await herdr(opts.config, ['pane', 'run', paneId, `exec sh ${shQuote(script)}`]);

        const pid = await waitForPid(opts.config, paneId, opts.entrypoint);
        if (!pid) {
            // Don't leave a half-started tab behind; the caller falls back to a detached spawn.
            await herdr(opts.config, ['pane', 'close', paneId]).catch(() => {});
            return { success: false, paneId, workspaceId, error: `Happy process did not start in herdr pane ${paneId}` };
        }
        logger.debug(`[HERDR] Session started in pane ${paneId} (workspace ${workspaceId}), PID ${pid}`);
        return { success: true, pid, paneId, workspaceId };
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}
