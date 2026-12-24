import { logger } from "@/ui/logger";
import { claudeLocal, ExitCodeError } from "./claudeLocal";
import { Session } from "./session";
import { Future } from "@/utils/future";
import { createSessionScanner } from "./utils/sessionScanner";
import { launchFailureMessage } from "./utils/launchFailureMessage";
import { RawJSONLines } from "./types";

/**
 * The model a main-thread assistant turn of this launch ran on, from the local transcript.
 * Entries written before [since] are replayed history (`--continue`, a reconnect): they
 * still reach the chat, but name the model an earlier run used.
 */
function localTurnModel(message: RawJSONLines, since: number): string | undefined {
    if (message.type !== 'assistant' || message.isSidechain === true) return undefined;
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp !== 'string' || !(Date.parse(timestamp) >= since)) return undefined;
    const model = message.message?.model;
    return model && model !== '<synthetic>' ? model : undefined;
}

/** Whether a turn's model is the one already published; transcripts drop a `[1m]` suffix. */
function isPublishedModel(published: string | undefined, model: string): boolean {
    return published !== undefined && published.replace(/\[1m\]$/i, '') === model;
}

/**
 * Turn boundaries in the local transcript: a typed prompt starts a turn, Claude Code's
 * `turn_duration` record (or an interrupt) ends it. Tool calls in between keep it busy,
 * which the fetch-based thinking flag does not (no request is in flight while a tool runs).
 */
export function localTurnBoundary(message: RawJSONLines): 'start' | 'end' | undefined {
    const m = message as any;
    if (m.type === 'system' && m.subtype === 'turn_duration') return 'end';
    if (m.type !== 'user' || m.isSidechain === true || m.isMeta === true) return undefined;
    const content = m.message?.content;
    const texts: string[] = typeof content === 'string'
        ? [content]
        : Array.isArray(content) ? content.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')) : [];
    if (texts.length === 0) return undefined; // tool results
    if (texts.some((t) => t.startsWith('[Request interrupted by user'))) return 'end';
    return 'start';
}

export type LauncherResult = { type: 'switch' } | { type: 'exit', code: number };

export async function claudeLocalLauncher(session: Session): Promise<LauncherResult> {

    let scannerMessageChain = Promise.resolve();
    let lastTurnModel: string | undefined;
    const launchedAt = Date.now();
    // An app message waits for the local turn to finish instead of killing it.
    let turnBusy = false;
    let switchPending = false;
    let requestSwitch: (() => void) | null = null;

    // Create scanner
    const scanner = await createSessionScanner({
        sessionId: session.sessionId,
        workingDirectory: session.path,
        env: { ...process.env, ...session.claudeEnvVars },
        onMessage: (message) => { 
            // Block SDK summary messages - we generate our own
            // Replayed history (--resume) says nothing about the turn running now.
            const timestamp = (message as { timestamp?: unknown }).timestamp;
            const boundary = typeof timestamp === 'string' && Date.parse(timestamp) >= launchedAt
                ? localTurnBoundary(message)
                : undefined;
            if (boundary) {
                turnBusy = boundary === 'start';
                if (!turnBusy && switchPending) {
                    logger.debug('[local]: turn finished, switching to remote for queued app message');
                    requestSwitch?.();
                }
            }
            if (message.type !== 'summary') {
                // The terminal can switch models (/model): publish what local turns run,
                // so an unpicked app composer shows and sends that model, not a stale one.
                const model = localTurnModel(message, launchedAt);
                if (model && model !== lastTurnModel) {
                    lastTurnModel = model;
                    session.client.updateMetadata((metadata) => isPublishedModel(metadata.currentModelCode, model)
                        ? metadata
                        : { ...metadata, currentModelCode: model });
                }
                scannerMessageChain = scannerMessageChain.then(async () => {
                    try {
                        await session.client.sendClaudeSessionMessageFromLocalTranscript(message);
                    } catch (error) {
                        logger.debug('[local]: failed to send Claude transcript message', error);
                    }
                });
            }
        }
    });
    
    // Register callback to notify scanner when session ID is found via hook
    // This is important for --continue/--resume where session ID is not known upfront
    const scannerSessionCallback = (sessionId: string) => {
        scanner.onNewSession(sessionId);
    };
    session.addSessionFoundCallback(scannerSessionCallback);


    // Handle abort
    let exitReason: LauncherResult | null = null;
    let switchRequested = false;
    const processAbortController = new AbortController();
    let exutFuture = new Future<void>();
    try {
        async function abort() {

            // Send abort signal
            if (!processAbortController.signal.aborted) {
                processAbortController.abort();
            }

            // Await full exit
            await exutFuture.promise;
        }

        async function doAbort() {
            logger.debug('[local]: doAbort');
            session.onAbort();

            // Switching to remote mode
            if (!exitReason) {
                exitReason = { type: 'switch' };
            }

            session.client.closeClaudeSessionTurn('cancelled');

            // Reset sent messages
            session.queue.reset();

            // Abort
            await abort();
        }

        async function doSwitch() {
            logger.debug('[local]: doSwitch');
            switchRequested = true;
            if (!processAbortController.signal.aborted) {
                processAbortController.abort();
            }
        }

        // When to abort
        session.client.rpcHandlerManager.registerHandler('abort', doAbort); // Abort current process, clean queue and switch to remote mode
        session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When user wants to switch to remote mode
        requestSwitch = () => { void doSwitch(); };
        session.queue.setOnMessage((_message: string, _mode) => {
            // Remote messages request control from the app. Stop local Claude
            // so queued app messages can be picked up by remote mode — but only
            // once the local turn is done; the explicit 'switch' RPC still
            // switches right away.
            if (turnBusy) {
                logger.debug('[local]: app message while a local turn runs, switching after it');
                switchPending = true;
                return;
            }
            void doSwitch();
        });

        // Exit if there are messages in the queue
        if (session.queue.size() > 0) {
            return { type: 'switch' };
        }

        // Handle session start
        const handleSessionStart = (sessionId: string) => {
            session.onSessionFound(sessionId);
            scanner.onNewSession(sessionId);
        }

        // Run local mode
        while (true) {
            // If we already have an exit reason, return it
            if (exitReason) {
                return exitReason;
            }

            // Launch
            logger.debug('[local]: launch');
            try {
                await claudeLocal({
                    path: session.path,
                    sessionId: session.sessionId,
                    onSessionFound: handleSessionStart,
                    onThinkingChange: session.onThinkingChange,
                    abort: processAbortController.signal,
                    claudeEnvVars: session.claudeEnvVars,
                    claudeArgs: session.claudeArgs,
                    model: session.model,
                    mcpServers: session.mcpServers,
                    allowedTools: session.allowedTools,
                    hookSettingsPath: session.hookSettingsPath,
                    sandboxConfig: session.sandboxConfig,
                });

                // Consume one-time Claude flags after spawn
                // For example we don't want to pass --resume flag after first spawn
                session.consumeOneTimeFlags();

                // Normal exit
                if (!exitReason) {
                    session.client.closeClaudeSessionTurn('completed');
                    exitReason = (switchRequested || session.queue.size() > 0)
                        ? { type: 'switch' }
                        : { type: 'exit', code: 0 };
                    break;
                }
            } catch (e) {
                logger.debug('[local]: launch error', e);
                // If Claude exited with non-zero exit code, propagate it
                if (e instanceof ExitCodeError) {
                    if (exitReason) {
                        break; // preserve existing exit reason (e.g. switch intent) — SIGTERM is expected
                    }
                    if (switchRequested || session.queue.size() > 0) {
                        session.client.closeClaudeSessionTurn('failed');
                        exitReason = { type: 'switch' };
                        break;
                    }
                    session.client.closeClaudeSessionTurn('failed');
                    exitReason = { type: 'exit', code: e.exitCode };
                    break;
                }
                if (!exitReason) {
                    session.client.sendSessionEvent({ type: 'message', message: launchFailureMessage(e) });
                    continue;
                } else {
                    break;
                }
            }
            logger.debug('[local]: launch done');
        }
    } finally {

        // Resolve future
        exutFuture.resolve(undefined);

        // Set handlers to no-op
        session.client.rpcHandlerManager.registerHandler('abort', async () => { });
        session.client.rpcHandlerManager.registerHandler('switch', async () => { });
        session.queue.setOnMessage(null);
        requestSwitch = null;
        
        // Remove session found callback
        session.removeSessionFoundCallback(scannerSessionCallback);

        // Cleanup
        await scanner.cleanup();
        await scannerMessageChain;
    }

    // Return
    return exitReason || { type: 'exit', code: 0 };
}
