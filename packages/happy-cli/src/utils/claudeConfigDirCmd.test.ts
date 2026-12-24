import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveClaudeConfigDir } from './claudeConfigDirCmd';

function script(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-ccd-'));
    const path = join(dir, 'pick');
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
}

describe('resolveClaudeConfigDir', () => {
    it('is a no-op without HAPPY_CLAUDE_CONFIG_DIR_CMD', async () => {
        expect(await resolveClaudeConfigDir({ env: {}, cwd: tmpdir() })).toBeUndefined();
    });

    it('passes cwd and claude session id, returns the printed dir', async () => {
        const cmd = script('echo "/cfg/${1##*/}-$2"');
        const cwd = mkdtempSync(join(tmpdir(), 'proj-'));
        const dir = await resolveClaudeConfigDir({ env: { HAPPY_CLAUDE_CONFIG_DIR_CMD: cmd }, cwd, claudeSessionId: 'abc' });
        expect(dir).toBe(`/cfg/${cwd.split('/').pop()}-abc`);
    });

    it('ignores relative output and failures', async () => {
        expect(await resolveClaudeConfigDir({ env: { HAPPY_CLAUDE_CONFIG_DIR_CMD: script('echo rel') }, cwd: tmpdir() })).toBeUndefined();
        expect(await resolveClaudeConfigDir({ env: { HAPPY_CLAUDE_CONFIG_DIR_CMD: script('exit 3') }, cwd: tmpdir() })).toBeUndefined();
        expect(await resolveClaudeConfigDir({ env: { HAPPY_CLAUDE_CONFIG_DIR_CMD: '/nonexistent' }, cwd: tmpdir() })).toBeUndefined();
    });
});
