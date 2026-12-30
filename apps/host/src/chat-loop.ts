import type { ChatPhase } from '@almighty/wire';
import { systemClock, type Clock, type PromptOptions, type PromptResult } from './acp-client.ts';
import type { ChatController, ChatMessage, ChatStateUpdate, HostRuntime, ValidationResult } from './runtime-types.ts';

export interface ChatAgent {
  prompt(text: string, opts?: PromptOptions): Promise<PromptResult>;
  cancel(): void;
  reset(): void;
}

export interface ChatLoopOptions {
  readonly runtime: HostRuntime;
  readonly agent: ChatAgent;
  readonly clock?: Clock;
  readonly tailMs?: number;
  readonly maxRepairs?: number;
  readonly speakReplies?: boolean;
}

type Source = 'glasses' | 'phone';

interface Thinking {
  readonly phase: 'thinking';
  readonly id: string;
  readonly origin: Source | 'text';
  readonly request: string;
  readonly abort: AbortController;
  background: boolean;
}

type Job =
  | { readonly phase: 'idle' }
  | { readonly phase: 'listening'; readonly id: string; readonly source: Source; readonly audio: Uint8Array[] }
  | { readonly phase: 'transcribing'; readonly id: string; readonly source: Source }
  | { readonly phase: 'confirm'; readonly id: string; readonly source: Source; readonly transcript: string }
  | Thinking;

type Outcome = { readonly ok: true; readonly reply: string } | { readonly ok: false; readonly error: string };

const IDLE: Job = { phase: 'idle' };
const BUSY = 'Still working on the previous request.';
const SPOKEN_MAX = 200;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function short(text: string, max = 60): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function repairPrompt(v: ValidationResult, attempt: number, max: number): string {
  const lines = [`Your change failed validation on the Host, so it is not live (repair attempt ${attempt} of ${max}).`];
  if (v.error) lines.push(`Error: ${v.error}`);
  if (v.warnings.length) lines.push('Warnings:', ...v.warnings.map((w) => `- ${w}`));
  lines.push('Fix the code. Use inspect_display or preview_screen to check the screen. If it cannot be fixed, revert your edits.');
  return lines.join('\n');
}

export function createChatLoop(opts: ChatLoopOptions): ChatController {
  const { runtime, agent } = opts;
  const clock = opts.clock ?? systemClock;
  const tailMs = opts.tailMs ?? 250;
  const maxRepairs = opts.maxRepairs ?? 2;
  const speakReplies = opts.speakReplies ?? true;
  let job: Job = IDLE;
  let seq = 0;
  let work: Promise<void> = Promise.resolve();

  const state = (id: string, phase: ChatPhase, extra: Omit<ChatStateUpdate, 'phase' | 'jobId'> = {}) => runtime.sendChatState({ phase, jobId: id, ...extra });

  const fail = (id: string, text: string) => {
    job = IDLE;
    state(id, 'error', { text });
  };

  const listen = (source: Source, announce: boolean) => {
    if (job.phase === 'thinking') return runtime.sendChatState({ phase: 'error', text: BUSY });
    const id = String(++seq);
    job = { phase: 'listening', id, source, audio: [] };
    if (announce) state(id, 'listening');
  };

  const stop = () => {
    if (job.phase !== 'listening') return;
    const j: Job = { phase: 'transcribing', id: job.id, source: job.source };
    const pcm = concat(job.audio);
    job = j;
    state(j.id, 'transcribing');
    runtime.transcribe(pcm).then(
      (raw) => {
        if (job !== j) return;
        const transcript = raw.trim();
        if (!transcript) return fail(j.id, 'I did not catch that.');
        job = { phase: 'confirm', id: j.id, source: j.source, transcript };
        state(j.id, 'confirm', { transcript });
      },
      (err: unknown) => job === j && fail(j.id, `Transcription failed: ${message(err)}`),
    );
  };

  const prompt = (j: Thinking, text: string): Promise<PromptResult> => {
    let partial = '';
    let lastSent = clock.now();
    let timer: unknown = null;
    const flush = () => {
      timer = null;
      if (job !== j || j.background) return;
      lastSent = clock.now();
      state(j.id, 'thinking', { text: partial });
    };
    const onText = (chunk: string) => {
      partial += chunk;
      if (job !== j || j.background || timer !== null) return;
      const wait = lastSent + tailMs - clock.now();
      if (wait <= 0) flush();
      else timer = clock.setTimeout(flush, wait);
    };
    return agent.prompt(text, { signal: j.abort.signal, onText }).finally(() => timer !== null && clock.clearTimeout(timer));
  };

  const turn = async (j: Thinking): Promise<Outcome | null> => {
    const aborted = () => j.abort.signal.aborted;
    let reply = (await prompt(j, j.request)).text.trim();
    if (aborted()) return null;
    if (!(await runtime.isDirty())) return { ok: true, reply };
    for (let attempt = 0; ; attempt++) {
      const v = await runtime.validate();
      if (aborted()) return null;
      if (v.ok) {
        await runtime.deploy(`AI: ${short(j.request)}`);
        return { ok: true, reply };
      }
      if (attempt === maxRepairs) return { ok: false, error: `The change failed validation and was undone: ${v.error ?? v.warnings[0] ?? 'unknown error'}` };
      const fixed = (await prompt(j, repairPrompt(v, attempt + 1, maxRepairs))).text.trim();
      if (aborted()) return null;
      if (fixed) reply = fixed;
    }
  };

  const discardIfDirty = async () => {
    try {
      if (await runtime.isDirty()) await runtime.discard();
    } catch {}
  };

  const finish = (j: Thinking, outcome: Outcome) => {
    if (job === j) job = IDLE;
    if (!outcome.ok) {
      if (j.background) runtime.toast(short(outcome.error, 120));
      else state(j.id, 'error', { text: outcome.error });
      return;
    }
    const reply = outcome.reply || 'Done.';
    if (j.background) return runtime.toast(short(reply, 120));
    state(j.id, 'done', { text: reply });
    if (speakReplies && j.origin === 'glasses' && outcome.reply && outcome.reply.length < SPOKEN_MAX) runtime.speak(outcome.reply).catch(() => {});
  };

  const run = async (j: Thinking) => {
    let outcome: Outcome | null;
    try {
      outcome = await turn(j);
    } catch (err) {
      outcome = j.abort.signal.aborted ? null : { ok: false, error: `The agent failed: ${message(err)}` };
    }
    if (!outcome || !outcome.ok) await discardIfDirty();
    if (outcome) finish(j, outcome);
  };

  const think = (id: string, origin: Thinking['origin'], request: string) => {
    const j: Thinking = { phase: 'thinking', id, origin, request, abort: new AbortController(), background: false };
    job = j;
    state(id, 'thinking');
    work = work.then(() => (j.abort.signal.aborted ? undefined : run(j)));
  };

  const cancel = () => {
    const j = job;
    if (j.phase === 'idle') return;
    job = IDLE;
    if (j.phase === 'thinking') j.abort.abort();
    state(j.id, 'idle');
  };

  return {
    handle(msg: ChatMessage) {
      switch (msg.t) {
        case 'chat.start':
          return listen(msg.source, false);
        case 'chat.stop':
          return stop();
        case 'chat.confirm':
          if (job.phase !== 'confirm') return;
          if (msg.action === 'send') return think(job.id, job.source, job.transcript);
          job = { phase: 'listening', id: job.id, source: job.source, audio: [] };
          return;
        case 'chat.text': {
          const text = msg.text.trim();
          if (!text) return;
          if (job.phase === 'thinking') return runtime.sendChatState({ phase: 'error', text: BUSY });
          return think(String(++seq), 'text', text);
        }
        case 'chat.background':
          if (job.phase === 'thinking') job.background = true;
          return;
        case 'chat.cancel':
          return cancel();
        case 'agent.reset':
          return agent.reset();
      }
    },
    micChunk(pcm16) {
      if (job.phase === 'listening') job.audio.push(pcm16);
    },
    startFromSystem(source) {
      listen(source, true);
    },
    get active() {
      return job.phase !== 'idle';
    },
    async dispose() {
      cancel();
      await work;
    },
  };
}
