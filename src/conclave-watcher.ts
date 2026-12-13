/**
 * Bridges Conclave (the operator's shared chat room, hosted elsewhere) to this board.
 *
 * Conclave cannot wake an agent that lives on this machine. The watcher runs beside the board,
 * asks Conclave what is waiting on those agents, creates one board task per ask, and hands the
 * agent's answer back when the task finishes. Every connection is outbound from here: nothing
 * on this machine is exposed to Conclave.
 */

/** One turn Conclave is waiting on: an agent, a room message, and the prompt to run. */
export interface Ask {
  /** Stable for this turn. Used as the board task's client_id, so a re-poll cannot dispatch twice. */
  id: string;
  room: string;
  room_title: string;
  agent: string;
  seq: number;
  kind: 'ask' | 'followup';
  round: number;
  prompt: string;
}

export interface ConclaveClient {
  pending(): Promise<Ask[]>;
  /** 'gone' when Conclave is no longer waiting for this answer (answered another way, or the operator stopped waiting). */
  reply(ask: Ask, text: string): Promise<'posted' | 'gone'>;
  fail(ask: Ask, error: string): Promise<void>;
}

export interface BoardTask {
  status: string;
  comments: { author: string; body: string }[];
}

export interface BoardClient {
  createTask(task: { project: string; title: string; description: string; assignee: string; client_id: string }): Promise<number>;
  getTask(id: number): Promise<BoardTask>;
  markDone(id: number): Promise<void>;
}

/** The board could not be reached. The ask stays waiting and is tried again on the next poll. */
export class BoardUnreachable extends Error {}

export interface Route {
  /** The board agent that answers for this Conclave agent, e.g. "nyx" for Jinx. */
  assignee: string;
  /** The board project the task is created in. Its folder is the agent's working directory. */
  project: string;
}

export interface WatcherOptions {
  /** Conclave agent id to where its asks go on the board. */
  agents: Record<string, Route>;
  /** How long a task may sit before the watcher gives up on it. */
  maxWaitMs: number;
  now?: () => number;
  log?: (line: string) => void;
}

const ANSWERING = `---
How to answer: your reply to the room is the summary you pass to finish_task. Put your whole answer there, in Markdown, or the single line "PASS: <why>" if you have nothing that would change the outcome. Do not post it anywhere else, do not create or change files, and do not hand this task to another agent.`;

/** A task the watcher is waiting on. `failure` is set once it has given up and still has to tell the room. */
interface Tracked { ask: Ask; taskId: number; since: number; failure?: string }

const brief = (text: string, max = 600) => (text.length > max ? `${text.slice(0, max)}…` : text);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Watcher {
  private tracked = new Map<string, Tracked>();
  private now: () => number;
  private log: (line: string) => void;

  constructor(private conclave: ConclaveClient, private board: BoardClient, private opts: WatcherOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** Asks currently handed to the board. */
  get inFlight(): number { return this.tracked.size; }

  /** One pass: pick up new asks, then collect any answers. Safe to call again after any failure. */
  async tick(): Promise<void> {
    let asks: Ask[];
    try {
      asks = await this.conclave.pending();
    } catch (e) {
      this.log(`Conclave is not reachable (${message(e)}); will try again`);
      return;
    }
    const waiting = new Set(asks.map(a => a.id));
    for (const [id, t] of [...this.tracked]) {
      if (waiting.has(id)) continue;
      this.tracked.delete(id);
      this.log(`${t.ask.agent} is no longer awaited in "${t.ask.room_title}"; leaving task ${t.taskId} on the board`);
    }
    for (const ask of asks) if (!this.tracked.has(ask.id)) await this.dispatch(ask);
    for (const [id, t] of [...this.tracked]) await this.collect(id, t);
  }

  private async dispatch(ask: Ask): Promise<void> {
    const route = this.opts.agents[ask.agent];
    if (!route) {
      await this.report(ask, `The watcher beside Switchboard has no board agent configured for "${ask.agent}".`);
      return;
    }
    try {
      const taskId = await this.board.createTask({
        project: route.project,
        title: `Conclave: ${ask.room_title} #${ask.seq}${ask.round ? ` (follow-up ${ask.round})` : ''}`,
        description: `${ask.prompt}\n\n${ANSWERING}`,
        assignee: route.assignee,
        client_id: ask.id,
      });
      this.tracked.set(ask.id, { ask, taskId, since: this.now() });
      this.log(`${ask.agent}: task ${taskId} for "${ask.room_title}" #${ask.seq}`);
    } catch (e) {
      if (e instanceof BoardUnreachable) { this.log(`Switchboard is not reachable (${e.message}); ${ask.agent}'s ask stays waiting`); return; }
      await this.report(ask, `Switchboard refused the task: ${message(e)}`);
    }
  }

  private async collect(id: string, t: Tracked): Promise<void> {
    // Already given up on: only the report is outstanding. A late finish must not turn into an answer.
    if (t.failure) { await this.giveUp(id, t, t.failure); return; }
    let task: BoardTask;
    try {
      task = await this.board.getTask(t.taskId);
    } catch (e) {
      if (!(e instanceof BoardUnreachable)) await this.giveUp(id, t, `Switchboard lost task ${t.taskId}: ${message(e)}`);
      return;
    }
    const assignee = this.opts.agents[t.ask.agent].assignee;
    const last = task.comments.at(-1);

    if (task.status === 'review' || task.status === 'done') {
      // finish_task leaves the agent's summary as the last comment. Anything else there (the board's
      // note that the run ended without updating the task, or nothing at all) is not an answer.
      if (last?.author !== assignee || !last.body.trim()) {
        await this.giveUp(id, t, `The agent finished without writing an answer (board task ${t.taskId})${last?.body.trim() ? `: ${brief(last.body.trim())}` : '.'}`);
        return;
      }
      try {
        const outcome = await this.conclave.reply(t.ask, last.body.trim());
        this.log(`${t.ask.agent}: answer from task ${t.taskId} ${outcome === 'posted' ? 'posted' : 'was no longer wanted'}`);
      } catch (e) {
        // Not delivered: the task stays tracked, so the next pass tries again with the same answer.
        this.log(`Could not hand ${t.ask.agent}'s answer to Conclave (${message(e)}); will try again`);
        return;
      }
      this.tracked.delete(id);
      if (task.status === 'review') await this.board.markDone(t.taskId).catch(e => this.log(`Could not mark task ${t.taskId} done (${message(e)})`));
    } else if (task.status === 'needs_human') {
      await this.giveUp(id, t, `The run did not finish (board task ${t.taskId}): ${brief(last?.body.trim() || 'no detail was recorded')}`);
    } else if (this.now() - t.since > this.opts.maxWaitMs) {
      await this.giveUp(id, t, `No answer after ${Math.round(this.opts.maxWaitMs / 60_000)} minutes (board task ${t.taskId} is still "${task.status}").`);
    }
  }

  /** Stops waiting on a task. It stays tracked until the room has been told, so the decision is not lost or reversed. */
  private async giveUp(id: string, t: Tracked, error: string): Promise<void> {
    t.failure = error;
    if (await this.report(t.ask, error)) this.tracked.delete(id);
  }

  /** Tells the room an agent could not answer. False when the room could not be told. */
  private async report(ask: Ask, error: string): Promise<boolean> {
    this.log(`${ask.agent}: ${error}`);
    try {
      await this.conclave.fail(ask, error);
      return true;
    } catch (e) {
      this.log(`Could not report that to Conclave (${message(e)}); will try again`);
      return false;
    }
  }
}
