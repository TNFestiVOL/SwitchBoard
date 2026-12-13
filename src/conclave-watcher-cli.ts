import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { BoardUnreachable, Watcher, type Ask, type BoardClient, type BoardTask, type ConclaveClient } from './conclave-watcher.js';
import { AGENT_IDS } from './types.js';

const schema = z.object({
  conclaveUrl: z.string().url(),
  tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('CONCLAVE_WATCHER_TOKEN'),
  boardUrl: z.string().url().default('http://127.0.0.1:4680'),
  pollMs: z.number().int().min(1000).default(15_000),
  maxWaitMinutes: z.number().min(1).default(30),
  agents: z.record(z.object({ assignee: z.enum(AGENT_IDS), project: z.string().min(1) })).refine(a => Object.keys(a).length > 0, 'list at least one agent'),
});
export type WatcherConfig = z.infer<typeof schema>;
export const parseWatcherConfig = (raw: unknown): WatcherConfig => schema.parse(raw);

/** Conclave's watch API. The token can only see asks for dispatched agents and answer them. */
export class ConclaveHttp implements ConclaveClient {
  constructor(private url: URL, private token: string, private fetcher: typeof fetch = fetch) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    return this.fetcher(new URL(path, this.url), {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  }
  private async refuse(res: Response): Promise<never> {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }

  async pending(): Promise<Ask[]> {
    const res = await this.call('GET', '/watch/pending');
    if (!res.ok) await this.refuse(res);
    return ((await res.json()) as { asks: Ask[] }).asks;
  }
  async reply(ask: Ask, text: string): Promise<'posted' | 'gone'> {
    const res = await this.call('POST', '/watch/replies', { room: ask.room, agent: ask.agent, seq: ask.seq, text, client_id: ask.id });
    if (res.ok) return 'posted';
    // Conclave answers 409 when nothing is waiting any more, and 404 when the room or membership is gone.
    if (res.status === 409 || res.status === 404) return 'gone';
    return this.refuse(res);
  }
  async fail(ask: Ask, error: string): Promise<void> {
    const res = await this.call('POST', '/watch/failures', { room: ask.room, agent: ask.agent, seq: ask.seq, error });
    if (!res.ok && res.status !== 409 && res.status !== 404) await this.refuse(res);
  }
}

/** The board, through its own MCP endpoint as the human operator. That endpoint only answers on this machine. */
export class McpBoard implements BoardClient {
  constructor(private boardUrl: URL) {}

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const client = new Client({ name: 'conclave-watcher', version: '0.1.0' });
    let result: { content: { text: string }[]; isError?: boolean };
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/human', this.boardUrl)));
      result = await client.callTool({ name, arguments: args }) as typeof result;
    } catch (e) {
      throw new BoardUnreachable(e instanceof Error ? e.message : String(e));
    } finally {
      await client.close().catch(() => {});
    }
    const text = result.content[0]?.text ?? '';
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }

  async createTask(task: { project: string; title: string; description: string; assignee: string; client_id: string }): Promise<number> {
    return ((await this.call('create_task', task)) as { id: number }).id;
  }
  async getTask(id: number): Promise<BoardTask> {
    const detail = (await this.call('get_task', { id })) as { task: { status: string }; comments: { author: string; body: string }[] };
    return { status: detail.task.status, comments: detail.comments };
  }
  async markDone(id: number): Promise<void> {
    await this.call('update_status', { id, status: 'done', expected_status: 'review' });
  }
}

export async function watcherMain(configPath: string): Promise<void> {
  const root = dirname(resolve(configPath));
  // Same convention as the board: a .env beside the config, never overriding the real environment.
  try {
    for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
  } catch { /* no .env: fine */ }

  const cfg = parseWatcherConfig(JSON.parse(readFileSync(configPath, 'utf8').replace(/^﻿/, '')));
  const token = process.env[cfg.tokenEnv] ?? '';
  if (token.length < 32) throw new Error(`Set ${cfg.tokenEnv} to the watcher token from Conclave (at least 32 characters)`);
  const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);
  const watcher = new Watcher(new ConclaveHttp(new URL(cfg.conclaveUrl), token), new McpBoard(new URL(cfg.boardUrl)), {
    agents: cfg.agents, maxWaitMs: cfg.maxWaitMinutes * 60_000, log,
  });

  let stopping = false;
  const stop = () => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  log(`Watching ${cfg.conclaveUrl} for ${Object.keys(cfg.agents).join(', ')}; board at ${cfg.boardUrl}`);
  while (!stopping) {
    await watcher.tick().catch(e => log(`Unexpected error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
    await new Promise(r => setTimeout(r, cfg.pollMs));
  }
  log(`Stopped with ${watcher.inFlight} task(s) still on the board; they are picked up again on the next start`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  watcherMain(process.argv[2] ?? 'conclave-watcher.config.json').catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
