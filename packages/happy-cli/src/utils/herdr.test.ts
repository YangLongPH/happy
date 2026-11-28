import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLauncherScript, getHerdrSpawnConfig, shQuote } from './herdr';

describe('getHerdrSpawnConfig', () => {
    it('is disabled unless HAPPY_SPAWN_IN=herdr', () => {
        expect(getHerdrSpawnConfig({})).toBeNull();
        expect(getHerdrSpawnConfig({ HAPPY_SPAWN_IN: 'tmux' })).toBeNull();
    });

    it('defaults workspace and binary', () => {
        expect(getHerdrSpawnConfig({ HAPPY_SPAWN_IN: 'herdr' })).toEqual({ bin: 'herdr', workspaceLabel: 'happy' });
    });

    it('reads per-profile workspace and binary', () => {
        expect(getHerdrSpawnConfig({
            HAPPY_SPAWN_IN: 'herdr',
            HAPPY_HERDR_WORKSPACE: 'happy-w',
            HAPPY_HERDR_BIN: '/opt/herdr',
        })).toEqual({ bin: '/opt/herdr', workspaceLabel: 'happy-w' });
    });
});

describe('shQuote', () => {
    it('escapes single quotes', () => {
        expect(shQuote(`it's`)).toBe(`'it'\\''s'`);
    });
});

describe('buildLauncherScript', () => {
    it('keeps pane-owned vars, skips invalid keys, unsets scoped keys', () => {
        const script = buildLauncherScript({
            argv: ['node', 'index.mjs', 'claude'],
            cwd: '/tmp',
            env: { FOO: 'bar', TERM: 'dumb', 'BAD-KEY': 'x', EMPTY: undefined },
            unsetKeys: ['HAPPY_SIDE_CHAT'],
        });
        expect(script).toContain(`export FOO='bar'`);
        expect(script).not.toContain('TERM=');
        expect(script).not.toContain('BAD-KEY');
        expect(script).not.toContain('EMPTY');
        expect(script).toContain('unset HAPPY_SIDE_CHAT');
        expect(script.trimEnd().split('\n').pop()).toBe(`exec 'node' 'index.mjs' 'claude'`);
    });

    it('drops parent Claude Code markers and herdr caller ids', () => {
        const script = buildLauncherScript({
            argv: ['node'],
            cwd: '/tmp',
            env: {
                CLAUDE_CODE_CHILD_SESSION: '1',
                CLAUDECODE: '1',
                CLAUDE_CODE_SESSION_ID: 'abc',
                HERDR_PANE_ID: 'w1:p1',
                CLAUDE_CONFIG_DIR: '/home/u/.claude-work',
            },
        });
        expect(script).not.toMatch(/export (CLAUDE_CODE_CHILD_SESSION|CLAUDECODE|CLAUDE_CODE_SESSION_ID|HERDR_PANE_ID)=/);
        expect(script).toContain('unset CLAUDE_CODE_CHILD_SESSION');
        expect(script).toContain(`export CLAUDE_CONFIG_DIR='/home/u/.claude-work'`);
    });

    it('runs under sh: removes itself, applies env and cwd', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-herdr-test-'));
        const file = join(dir, 'launch.sh');
        writeFileSync(file, buildLauncherScript({
            argv: ['sh', '-c', 'printf "%s|%s|%s" "$FOO" "$(pwd)" "${HAPPY_SIDE_CHAT-unset}"'],
            cwd: '/tmp',
            env: { FOO: `a 'quoted' $value` },
            unsetKeys: ['HAPPY_SIDE_CHAT'],
        }));
        const out = execFileSync('sh', [file], { env: { ...process.env, HAPPY_SIDE_CHAT: '1' } }).toString();
        expect(out).toBe(`a 'quoted' $value|/tmp|unset`);
        expect(existsSync(dir)).toBe(false);
    });
});
