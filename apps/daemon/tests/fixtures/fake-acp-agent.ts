#!/usr/bin/env node
/**
 * Fake ACP stdio agent for daemon run-lifecycle specs. Any runtime whose
 * `streamFormat` is `acp-json-rpc` can be pointed at it through its `*_BIN`
 * override; it answers `--version` and otherwise speaks just enough ACP for one
 * turn: initialize → session/new → session/prompt.
 *
 * Faults are selected by environment. They apply to the first
 * FAKE_ACP_FAULTY_PROMPTS prompts (default: every prompt) counted in
 * FAKE_ACP_PROMPT_COUNT_FILE, so a same-run retry can meet a healthy agent.
 * Counting prompts rather than processes keeps model detection, which also
 * launches the ACP command, from consuming an attempt.
 *
 *   FAKE_ACP_PROMPT_ERROR           – reject the prompt with this message
 *   FAKE_ACP_STALL=1                – never answer the prompt
 *   FAKE_ACP_STALL_HEARTBEAT_MS     – contentless updates while stalled (20; 0 = silent)
 *   FAKE_ACP_STALL_TEXT             – text streamed before the stall
 *   FAKE_ACP_STALL_OPEN_TOOL=1      – leave a tool call open before the stall
 *   FAKE_ACP_STALL_DESCENDANT_ACTIVITY_FILE / _PID_FILE
 *                                   – leave a SIGTERM-proof child appending here
 *
 * Always in effect:
 *   FAKE_ACP_TEXT                   – reply of a healthy turn
 *   FAKE_ACP_RESULT_DELAY_MS        – delay between the reply and its result
 *   FAKE_ACP_OMIT_USAGE=1           – leave usage out of the result
 *   FAKE_ACP_STDERR_ON_SIGTERM=1    – log one line on SIGTERM, then exit 143
 *   FAKE_ACP_IGNORE_SIGTERM=1       – refuse to exit on SIGTERM
 *   FAKE_ACP_EXIT_CODE_ON_SIGTERM   – exit with this code on SIGTERM
 *   FAKE_ACP_EXIT_DELAY_AFTER_EOF_MS / FAKE_ACP_EXIT_CODE_AFTER_EOF
 *                                   – shutdown after the host closes stdin
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { argv, env, exit, stderr, stdin, stdout } from 'node:process';

type JsonRpcMessage = { id?: number | string; method?: string };

const SESSION_ID = 'fake-acp-session-1';

if (argv.includes('--version')) {
  stdout.write('fake-acp-agent 1.0.0\n');
  exit(0);
}

const stderrOnSigterm = env.FAKE_ACP_STDERR_ON_SIGTERM === '1';
const ignoreSigterm = env.FAKE_ACP_IGNORE_SIGTERM === '1';
const exitCodeOnSigterm = env.FAKE_ACP_EXIT_CODE_ON_SIGTERM;
if (stderrOnSigterm || ignoreSigterm || exitCodeOnSigterm !== undefined) {
  // Announced once, like a real CLI, not once per signal: repeating it would
  // keep pushing the host's timers out and hide the race this models.
  let announced = false;
  process.on('SIGTERM', () => {
    if (stderrOnSigterm && !announced) {
      announced = true;
      stderr.write('[fake-acp-agent] shutting down after SIGTERM\n');
    }
    if (!ignoreSigterm) exit(Number(exitCodeOnSigterm ?? 143));
  });
}

function write(message: Record<string, unknown>): void {
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function update(payload: Record<string, unknown>): void {
  write({ method: 'session/update', params: { sessionId: SESSION_ID, update: payload } });
}

function streamText(text: string): void {
  for (const chunk of text.match(/.{1,16}/gs) ?? []) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
  }
}

/** Records this prompt and says whether the configured fault applies to it. */
function promptIsFaulty(): boolean {
  const limit = Number(env.FAKE_ACP_FAULTY_PROMPTS ?? Number.POSITIVE_INFINITY);
  const file = env.FAKE_ACP_PROMPT_COUNT_FILE;
  if (!file) return limit > 0;
  let seen = 0;
  try { seen = Number(readFileSync(file, 'utf8')) || 0; } catch { /* first prompt */ }
  writeFileSync(file, String(seen + 1));
  return seen < limit;
}

function stall(): void {
  if (env.FAKE_ACP_STALL_TEXT) streamText(env.FAKE_ACP_STALL_TEXT);
  const activityFile = env.FAKE_ACP_STALL_DESCENDANT_ACTIVITY_FILE;
  if (activityFile) {
    const descendant = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      const tick = () => fs.appendFileSync(${JSON.stringify(activityFile)}, Date.now() + '\\n');
      tick();
      setInterval(tick, 25);
    `], { stdio: 'ignore' });
    const pidFile = env.FAKE_ACP_STALL_DESCENDANT_PID_FILE;
    if (pidFile) appendFileSync(pidFile, String(descendant.pid));
  }
  if (env.FAKE_ACP_STALL_OPEN_TOOL === '1') {
    // Non-terminal status, so the host keeps the call open for the whole stall.
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'fake-acp-open-tool-1',
      kind: 'read',
      title: 'Read design tokens',
      status: 'in_progress',
      rawInput: { path: 'tokens.json' },
    });
  }
  const heartbeatMs = Number(env.FAKE_ACP_STALL_HEARTBEAT_MS ?? 20);
  if (heartbeatMs > 0) setInterval(() => update({ sessionUpdate: 'heartbeat' }), heartbeatMs);
  else setInterval(() => {}, 60_000);
}

function handlePrompt(id: JsonRpcMessage['id']): void {
  if (promptIsFaulty()) {
    if (env.FAKE_ACP_PROMPT_ERROR) {
      write({ id, error: { code: -32602, message: env.FAKE_ACP_PROMPT_ERROR } });
      return;
    }
    if (env.FAKE_ACP_STALL === '1') {
      stall();
      return;
    }
  }
  streamText(env.FAKE_ACP_TEXT ?? 'Hello from the fake ACP agent.');
  setTimeout(() => write({
    id,
    result: {
      stopReason: 'end_turn',
      ...(env.FAKE_ACP_OMIT_USAGE === '1'
        ? {}
        : { usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } }),
    },
  }), Number(env.FAKE_ACP_RESULT_DELAY_MS ?? 0));
}

function handle({ id, method }: JsonRpcMessage): void {
  switch (method) {
    case 'initialize':
      write({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    case 'session/new':
      write({ id, result: { sessionId: SESSION_ID } });
      return;
    case 'session/prompt':
      handlePrompt(id);
      return;
    default:
      if (id !== undefined) write({ id, error: { code: -32601, message: `unknown method: ${method}` } });
  }
}

let buffer = '';
stdin.setEncoding('utf8');
stdin.on('data', (chunk: string) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) if (line.trim()) handle(JSON.parse(line) as JsonRpcMessage);
});
stdin.on('end', () => {
  // Real ACP runtimes exit on EOF, which is what lets the host finalize.
  setTimeout(
    () => exit(Number(env.FAKE_ACP_EXIT_CODE_AFTER_EOF ?? 0)),
    Number(env.FAKE_ACP_EXIT_DELAY_AFTER_EOF_MS ?? 0),
  );
});
