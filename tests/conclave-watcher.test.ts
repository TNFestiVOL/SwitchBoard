import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BoardUnreachable, Watcher, type Ask, type BoardClient, type BoardTask, type ConclaveClient } from '../src/conclave-watcher.js';
import { ConclaveHttp, McpBoard, parseWatcherConfig } from '../src/conclave-watcher-cli.js';
import { Dispatcher } from '../src/dispatcher.js';
import { EventBus } from '../src/events.js';
import type { Launcher, RunResult } from '../src/launcher.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import type { Agent } from '../src/types.js';

const ask = (over: Partial<Ask> = {}): Ask => ({
  id: 'cv-room_1-codex-4-0', room: 'room_1', room_title: 'Design', agent: 'codex', seq: 4, kind: 'ask', round: 0,
  prompt: 'You are taking part in a shared room as Codex.\n\n<transcript>\n[#4] Operator:\n@codex pick a queue\n</transcript>', ...over,
});

class FakeConclave implements ConclaveClient {
  asks: Ask[] = [];
  replies: { ask: Ask; text: string }[] = [];
  failures: { ask: Ask; error: string }[] = [];
  down = false;
  replyDown = false;
  failDown = false;
  gone = false;
  async pending() { if (this.down) throw new Error('offline'); return this.asks; }
  async reply(a: Ask, text: string) {
    if (this.replyDown) throw new Error('offline');
    this.asks = this.asks.filter(x => x.id !== a.id);
    if (this.gone) return 'gone' as const;
    this.replies.push({ ask: a, text });
    return 'posted' as const;
  }
  async fail(a: Ask, error: string) { if (this.failDown) throw new Error('offline'); this.failures.push({ ask: a, error }); this.asks = this.asks.filter(x => x.id !== a.id); }
}

class FakeBoard implements BoardClient {
  tasks = new Map<number, BoardTask & { input: { project: string; title: string; description: string; assignee: string; client_id: string } }>();
  byClient = new Map<string, number>();
  down = false;
  refuse: string | null = null;
  done: number[] = [];
  async createTask(input: { project: string; title: string; description: string; assignee: string; client_id: string }) {
    if (this.down) throw new BoardUnreachable('ECONNREFUSED');
    if (this.refuse) throw new Error(this.refuse);
    const existing = this.byClient.get(input.client_id);
    if (existing) return existing; // the board replays a create with a known client_id
    const id = this.tasks.size + 1;
    this.tasks.set(id, { status: 'ready', comments: [], input });
    this.byClient.set(input.client_id, id);
    return id;
  }
  async getTask(id: number) { if (this.down) throw new BoardUnreachable('ECONNREFUSED'); return this.tasks.get(id)!; }
  async markDone(id: number) { this.done.push(id); this.tasks.get(id)!.status = 'done'; }
  finish(id: number, author: string, body: string, status = 'review') { const t = this.tasks.get(id)!; t.comments.push({ author, body }); t.status = status; }
}

const ROUTES = { codex: { assignee: 'codex', project: 'conclave-codex' }, jinx: { assignee: 'nyx', project: 'conclave-jinx' } };
function setup(maxWaitMs = 60_000) {
  const conclave = new FakeConclave(), board = new FakeBoard(), log: string[] = [];
  let now = 0;
  const watcher = new Watcher(conclave, board, { agents: ROUTES, maxWaitMs, now: () => now, log: l => log.push(l) });
  return { conclave, board, watcher, log, advance: (ms: number) => { now += ms; } };
}

describe('watcher', () => {
  it('turns an ask into one board task and relays the agent\'s answer', async () => {
    const t = setup();
    t.conclave.asks = [ask(), ask({ id: 'cv-room_1-jinx-4-0', agent: 'jinx' })];
    await t.watcher.tick();
    await t.watcher.tick(); // a second poll before anything finishes creates nothing new
    expect([...t.board.tasks.values()].map(x => `${x.input.assignee}@${x.input.project}`)).toEqual(['codex@conclave-codex', 'nyx@conclave-jinx']);
    const created = t.board.tasks.get(1)!.input;
    expect(created.client_id).toBe('cv-room_1-codex-4-0');
    expect(created.title).toBe('Conclave: Design #4');
    expect(created.description).toContain('@codex pick a queue');
    expect(created.description).toMatch(/your reply to the room is the summary you pass to finish_task/);
    expect(created.description).toMatch(/do not create or change files/);

    t.board.finish(1, 'codex', 'progress note');
    t.board.tasks.get(1)!.status = 'in_progress';
    await t.watcher.tick();
    expect(t.conclave.replies).toEqual([]); // not finished yet

    t.board.finish(1, 'codex', '  Use the Postgres queue.  ');
    await t.watcher.tick();
    expect(t.conclave.replies).toEqual([{ ask: expect.objectContaining({ agent: 'codex' }), text: 'Use the Postgres queue.' }]);
    expect(t.board.done).toEqual([1]);
    expect(t.watcher.inFlight).toBe(1); // jinx still running
  });

  it('labels follow-ups and takes the assignee\'s last comment as the answer', async () => {
    const t = setup();
    t.conclave.asks = [ask({ id: 'cv-room_1-jinx-4-2', agent: 'jinx', kind: 'followup', round: 2 })];
    await t.watcher.tick();
    expect(t.board.tasks.get(1)!.input.title).toBe('Conclave: Design #4 (follow-up 2)');
    t.board.finish(1, 'nyx', 'progress note');
    t.board.finish(1, 'nyx', 'PASS: nothing to add');
    await t.watcher.tick();
    expect(t.conclave.replies[0].text).toBe('PASS: nothing to add');
  });

  it('picks its tasks up again after a restart without dispatching twice', async () => {
    const t = setup();
    t.conclave.asks = [ask()];
    await t.watcher.tick();
    const restarted = new Watcher(t.conclave, t.board, { agents: ROUTES, maxWaitMs: 60_000 });
    await restarted.tick();
    expect(t.board.tasks.size).toBe(1);
    t.board.finish(1, 'codex', 'Answer after restart');
    await restarted.tick();
    expect(t.conclave.replies.map(r => r.text)).toEqual(['Answer after restart']);
  });

  it('waits out an unreachable board or Conclave instead of failing the ask', async () => {
    const t = setup();
    t.conclave.asks = [ask()];
    t.board.down = true;
    await t.watcher.tick();
    expect(t.conclave.failures).toEqual([]);
    expect(t.watcher.inFlight).toBe(0);
    t.board.down = false;
    await t.watcher.tick();
    expect(t.board.tasks.size).toBe(1);

    t.conclave.down = true;
    t.board.finish(1, 'codex', 'Answer');
    await t.watcher.tick();
    t.conclave.down = false;
    t.conclave.replyDown = true;
    await t.watcher.tick(); // answer could not be delivered: kept
    expect(t.watcher.inFlight).toBe(1);
    expect(t.board.done).toEqual([]);
    t.conclave.replyDown = false;
    await t.watcher.tick();
    expect(t.conclave.replies.map(r => r.text)).toEqual(['Answer']);
    expect(t.log.join('\n')).toMatch(/Switchboard is not reachable[\s\S]*Conclave is not reachable[\s\S]*Could not hand codex's answer/);
  });

  it('tells the room when an agent cannot answer', async () => {
    const t = setup(60_000);
    t.conclave.asks = [ask({ id: 'a', agent: 'maple' })];
    await t.watcher.tick();
    expect(t.conclave.failures[0].error).toMatch(/no board agent configured for "maple"/);

    t.conclave.asks = [ask({ id: 'b' })];
    t.board.refuse = 'Unknown project "conclave-codex"';
    await t.watcher.tick();
    expect(t.conclave.failures[1].error).toBe('Switchboard refused the task: Unknown project "conclave-codex"');
    t.board.refuse = null;

    t.conclave.asks = [ask({ id: 'c' })];
    await t.watcher.tick();
    t.board.finish(1, 'human', `Run timed out. ${'x'.repeat(900)}`, 'needs_human');
    await t.watcher.tick();
    expect(t.conclave.failures[2].error).toMatch(/^The run did not finish \(board task 1\): Run timed out\. x+…$/);
    expect(t.conclave.failures[2].error.length).toBeLessThan(700);

    t.conclave.asks = [ask({ id: 'd' })];
    await t.watcher.tick();
    t.advance(61_000);
    await t.watcher.tick();
    expect(t.conclave.failures[3].error).toMatch(/No answer after 1 minutes \(board task 2 is still "ready"\)/);

    t.conclave.asks = [ask({ id: 'e' })];
    await t.watcher.tick();
    t.board.tasks.get(3)!.status = 'review'; // finished with no comment at all
    await t.watcher.tick();
    expect(t.conclave.failures[4].error).toBe('The agent finished without writing an answer (board task 3).');
    expect(t.watcher.inFlight).toBe(0);
  });

  it('does not pass off the board\'s own note, or a progress comment, as the agent\'s answer', async () => {
    const t = setup();
    t.conclave.asks = [ask()];
    await t.watcher.tick();
    // What the dispatcher leaves when a run exits cleanly without calling finish_task.
    t.board.finish(1, 'codex', 'Looking at the options now.', 'in_progress');
    t.board.finish(1, 'human', 'Run 7 (codex) succeeded but did not update the board. Output tail:\n...', 'review');
    await t.watcher.tick();
    expect(t.conclave.replies).toEqual([]);
    expect(t.board.done).toEqual([]);
    expect(t.conclave.failures[0].error).toMatch(/^The agent finished without writing an answer \(board task 1\): Run 7 \(codex\) succeeded but did not update the board/);
  });

  it('keeps a give-up until the room has been told, and never turns it into an answer', async () => {
    const t = setup(60_000);
    t.conclave.asks = [ask()];
    await t.watcher.tick();
    t.advance(61_000);
    t.conclave.failDown = true;
    await t.watcher.tick(); // timed out, but the room could not be told
    expect(t.watcher.inFlight).toBe(1);
    t.board.finish(1, 'codex', 'A late answer');
    await t.watcher.tick(); // still cannot tell the room; the late finish is not relayed
    expect(t.conclave.replies).toEqual([]);
    t.conclave.failDown = false;
    await t.watcher.tick();
    expect(t.conclave.failures.map(f => f.error)).toEqual(['No answer after 1 minutes (board task 1 is still "ready").']);
    expect(t.conclave.replies).toEqual([]);
    expect(t.watcher.inFlight).toBe(0);
  });

  it('drops a task the room stopped waiting for', async () => {
    const t = setup();
    t.conclave.asks = [ask()];
    await t.watcher.tick();
    t.conclave.asks = []; // the operator stopped waiting, or the reply was imported
    await t.watcher.tick();
    expect(t.watcher.inFlight).toBe(0);
    t.board.finish(1, 'codex', 'too late');
    await t.watcher.tick();
    expect(t.conclave.replies).toEqual([]);

    t.conclave.asks = [ask({ id: 'second' })];
    await t.watcher.tick();
    t.conclave.gone = true;
    t.board.finish(2, 'codex', 'answer nobody wants');
    await t.watcher.tick();
    expect(t.watcher.inFlight).toBe(0);
    expect(t.log.at(-1)).toMatch(/was no longer wanted/);
  });
});

describe('Conclave client', () => {
  it('sends the watcher token and reads Conclave\'s answers', async () => {
    const calls: { url: string; method: string; auth: string; body: unknown }[] = [];
    let status = 201;
    const fetcher = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), method: init.method!, auth: (init.headers as Record<string, string>).Authorization, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return url.pathname === '/watch/pending' ? Response.json({ asks: [ask()] }) : Response.json({ error: 'Nobody is waiting on you' }, { status });
    }) as unknown as typeof fetch;
    const conclave = new ConclaveHttp(new URL('https://conclave.test'), 'watcher-token', fetcher);
    expect(await conclave.pending()).toEqual([ask()]);
    expect(await conclave.reply(ask(), 'Answer')).toBe('posted');
    status = 409;
    expect(await conclave.reply(ask(), 'Answer')).toBe('gone');
    await conclave.fail(ask(), 'boom'); // a failure nobody is waiting for is not an error
    status = 500;
    await expect(conclave.reply(ask(), 'Answer')).rejects.toThrow(/Nobody is waiting/);
    expect(calls[1]).toEqual({ url: 'https://conclave.test/watch/replies', method: 'POST', auth: 'Bearer watcher-token', body: { room: 'room_1', agent: 'codex', seq: 4, text: 'Answer', client_id: 'cv-room_1-codex-4-0' } });
    expect(calls[3].body).toEqual({ room: 'room_1', agent: 'codex', seq: 4, error: 'boom' });
  });

  it('validates its config', () => {
    const cfg = parseWatcherConfig({ conclaveUrl: 'https://conclave.test', agents: { jinx: { assignee: 'nyx', project: 'conclave-jinx' } } });
    expect(cfg).toMatchObject({ boardUrl: 'http://127.0.0.1:4680', pollMs: 15_000, maxWaitMinutes: 30, tokenEnv: 'CONCLAVE_WATCHER_TOKEN' });
    expect(() => parseWatcherConfig({ conclaveUrl: 'https://conclave.test', agents: {} })).toThrow(/at least one agent/);
    expect(() => parseWatcherConfig({ conclaveUrl: 'https://conclave.test', agents: { maple: { assignee: 'chatgpt', project: 'x' } } })).toThrow();
  });
});

describe('watcher against a real board', () => {
  let httpServer: Server;
  afterEach(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  it('dispatches through the board to an agent and relays what it finishes with', async () => {
    const store = new Store(':memory:');
    const bus = new EventBus();
    let port = 0;
    const prompts: string[] = [];
    // Stands in for a real CLI: reads its prompt, then finishes the task with its answer.
    const launcher: Launcher = {
      async launch(agent: Agent, prompt: string): Promise<RunResult> {
        prompts.push(prompt);
        const taskId = Number(prompt.match(/task (\d+)/)![1]);
        const client = new Client({ name: 'fake-agent', version: '0.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${agent}`)));
        await client.callTool({ name: 'finish_task', arguments: { id: taskId, summary: 'Use the Postgres queue: it is already there.' } });
        await client.close();
        return { ok: true, timedOut: false, exitCode: 0, outputTail: '', inputTokens: 1, outputTokens: 1, costEstimate: 0 };
      },
    };
    const dispatcher = new Dispatcher(store, launcher, bus, { budgets: { claude: { soft: 0, hard: 0 }, codex: { soft: 0, hard: 0 } }, bounceCap: 6 });
    const app = createApp({ store, bus, dispatcher });
    await new Promise<void>(resolve => { httpServer = app.listen(0, () => resolve()); });
    port = (httpServer.address() as { port: number }).port;
    const boardUrl = new URL(`http://127.0.0.1:${port}`);

    const conclave = new FakeConclave();
    const watcher = new Watcher(conclave, new McpBoard(boardUrl), { agents: ROUTES, maxWaitMs: 60_000 });

    // No project registered yet: the board refuses, and the room is told why.
    conclave.asks = [ask({ id: 'cv-early' })];
    await watcher.tick();
    expect(conclave.failures[0].error).toMatch(/Switchboard refused the task: .*conclave-codex/);

    await fetch(new URL('/api/projects', boardUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'conclave-codex', path: process.cwd() }) });
    conclave.asks = [ask()];
    const deadline = Date.now() + 8000;
    while (!conclave.replies.length && Date.now() < deadline) {
      await watcher.tick();
      await new Promise(r => setTimeout(r, 50));
    }
    expect(conclave.replies.map(r => r.text)).toEqual(['Use the Postgres queue: it is already there.']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('@codex pick a queue');
    const [task] = store.listTasks();
    expect(task).toMatchObject({ status: 'done', assignee: 'codex', created_by: 'human' });

    // A board that is not there is "unreachable", not a refusal.
    await expect(new McpBoard(new URL('http://127.0.0.1:9')).getTask(1)).rejects.toBeInstanceOf(BoardUnreachable);
  }, 20_000);
});
