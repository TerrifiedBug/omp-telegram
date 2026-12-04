// omp Telegram bridge — runs a Telegram bot inside an omp session. Inbound
// DMs/group-mentions are injected as user messages; assistant output streams
// back via draft/edit streaming. Access control (pairing, allowlists, groups)
// is user-managed through the /telegram command and never via the model.

import { constants, type Dirent, existsSync, readFileSync, statSync } from "node:fs";
import { access as fsAccess, readFile, readdir, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type Access,
  assertAllowedChat,
  notifyTarget,
  canAnswerPrompt,
  defaultAccess,
  effectiveDeliveryStatus,
  effectiveStreaming,
  isDmChat,
  isPairedOwnerDm,
  loadAccess,
  pairedOwnerId,
  resolveDmTopicsHost,
  resolveToken,
  updateAccess,
  statePath,
} from "./access";
import {
  acquireLock,
  isMissingThreadError,
  type TgMessage,
  Poller,
  readLockOwner,
  releaseLock,
  startLockHeartbeat,
  TgError,
  tg,
  webhookConflictHint,
} from "./api";
import { type BridgeHost, clearOwnerBotCommands, ensureControlTopic as ensureBridgeControlTopic, handleUpdate, syncBotCommands, tidyRemoteTopic } from "./bridge";
import { SpawnController, agentNameForSession, findSessionSpace, listControlSpaces, sendCommandMessage } from "./control";
import { daemonAlive, daemonDisableReason, ensureDaemon, readDaemonState } from "./daemon";
import { pruneInbox } from "./inbox";
import { Outbound, OutboundDeliveryError } from "./outbound";
import { PROMPT_SUPERSEDED, type PromptOption, type PromptQuestion, type PromptTarget, TelegramPromptController, formatPromptResult } from "./prompts";
import {
  DM_ROUTE_KEY,
  type ThreadEntry,
  claimDmOwner,
  claimThread,
  clearDmOwner,
  findAdoptableThread,
  isAlive,
  loadDmOwner,
  loadRegistry,
  sameSession,
  purgeRouteDir,
  releaseThread,
  sessionTopicTitle,
  watchRoute,
} from "./topics";
import { BlockedPings, askQuestionSummary } from "./blocked";
import { type ContentBlock, InboundDelivery, messageThreadId } from "./inbound";
import { AccessAdministration } from "./administration";
import { SETTINGS_GRAMMAR, SETTING_HELP } from "./settings";
import { DeliveryReporter } from "./delivery";
import { SessionCardController, formatContextUsage, publishSessionStatus, removeSessionStatus, type SessionStatusSnapshot } from "./session-status";
import { RunLifecycle } from "./run-lifecycle";
import { availableTopicName, topicName, TopicNameSync } from "./topic-name";
import { handleSessionRename } from "./session-rename";


interface SendParams {
  chat_id?: string;
  thread_id?: string;
  text: string;
  reply_to?: string;
  files?: string[];
  format?: "text" | "markdown";
}

interface ReactParams {
  chat_id?: string;
  message_id: string;
  emoji: string;
}
interface AskParams {
  questions: Array<{ id: string; question: string; options?: PromptOption[]; multi?: boolean; recommended?: number }>;
}

type ResolvedToolTarget = {
  chatId: string;
  threadId?: number;
  source: "active inbound" | "session topic" | "topic registry" | "DM owner";
};


interface PendingApproval {
  toolName: string;
  chatId: string;
  threadId?: number;
  timer?: NodeJS.Timeout;
  messageId?: number;
  resolved?: boolean;
  approved?: boolean;
}

/**
 * Subagent sessions (task tool, eval `agent()`, `/tan` clones) never touch the
 * bridge: no topic, no DM ownership, no status card. omp >= 18.3.2 says so via
 * `ctx.agent.kind`. Older hosts lack it; there, task sessions are headless and
 * always carried the yield tool (omp 18.10.2 later dropped yield from most of them).
 */
export function isTaskSubagent(
  ctx: { hasUI: boolean; agent?: { kind: "main" | "sub" } },
  activeTools: readonly string[],
): boolean {
  if (ctx.agent) return ctx.agent.kind === "sub";
  return !ctx.hasUI && activeTools.includes("yield");
}

/**
 * Argument-completion grammar for `/telegram <sub> …`. Each key is a token
 * offered at that position; a nested record describes the next position and
 * `null` marks a terminal (a free-form value or the end of the grammar). This
 * is the single source of truth for both the completion dropdown and the
 * subcommand list, so the accepted and suggested surfaces cannot drift.
 */
type CompletionNode = { [token: string]: CompletionNode | null };
const TELEGRAM_ARGS: CompletionNode = {
  status: null,
  doctor: null,
  retry: null,
  setup: null,
  daemon: { status: null, restart: null, stop: null },
  token: null,
  on: null,
  off: null,
  pair: null,
  deny: null,
  allow: null,
  remove: null,
  policy: { pairing: null, allowlist: null, disabled: null },
  group: { add: null, rm: null },
  set: SETTINGS_GRAMMAR,
  notify: { off: null, away: null, always: null, status: null, clear: null },
  own: { status: null, clear: null },
  topics: { on: null, off: null, status: null, tidy: { on: null, off: null, status: null }, names: { session: null, space: null, status: null } },
};
const SUBCOMMANDS = Object.keys(TELEGRAM_ARGS);

/** One-line orientation for each top-level subcommand in the completion dropdown. */
const SUBCOMMAND_HELP: Record<string, string> = {
  status: "bridge and session health",
  doctor: "diagnose bridge configuration",
  retry: "resend a reply Telegram never confirmed",
  setup: "guided local bridge setup",
  daemon: "control the background poller",
  token: "set the bot token",
  on: "start the bridge",
  off: "stop the bridge",
  pair: "pair a pending code",
  deny: "reject a pending code",
  allow: "set the owner by user id",
  remove: "remove a paired user",
  policy: "who may DM the bot",
  group: "manage group access",
  set: "tune bridge options",
  notify: "idle / blocked-input pings",
  own: "pin this session to receive untopiced DMs",
  topics: "per-project session topics",
};

/** Short descriptions for `/telegram set <key>` — these keys are otherwise opaque. */
const SET_KEY_HELP = SETTING_HELP;

/**
 * Status labels for the outbound modes. `false` is deliberately not "off": it
 * still finalizes a message per turn, and only `explicit` sends nothing on its
 * own.
 */
const STREAMING_LABEL: Record<string, string> = {
  true: "on",
  false: "per-turn",
  final: "final",
  explicit: "explicit (tool calls only)",
};

/**
 * Nested Tab-completions for `/telegram`. Walks {@link TELEGRAM_ARGS} along the
 * already-typed tokens and offers the tokens valid at the current position;
 * `dynamic` supplies live values (pending pairing codes, paired owners) for the
 * free-form single-argument subcommands. Each item's `value` is the FULL
 * argument replacement (the TUI swaps the whole argument text), so nested
 * positions round-trip correctly. Returns `null` to fall through when the
 * position takes a free value with nothing to suggest.
 */
export function telegramArgumentCompletions(
  prefix: string,
  dynamic: { pending: () => string[]; owners: () => string[]; groups: () => string[] } = {
    pending: () => [],
    owners: () => [],
    groups: () => [],
  },
): Array<{ value: string; label: string; description?: string }> | null {
  // Match tokens case-sensitively, matching the handler switch and the camelCase
  // `set` keys (e.g. `replyToMode`); lowercasing would make those unreachable.
  const trailingSpace = /\s$/.test(prefix);
  const typed = prefix.split(/\s+/).filter(Boolean);
  const fragment = trailingSpace ? "" : (typed.pop() ?? "");
  const done = typed;
  const base = done.length ? `${done.join(" ")} ` : "";
  const build = (options: string[], help?: Record<string, string>) => {
    const matched = options.filter((o) => o.startsWith(fragment));
    if (matched.length === 0) return null;
    return matched.map((o) => ({ value: `${base}${o} `, label: o, ...(help?.[o] ? { description: help[o] } : {}) }));
  };

  // Free-form single-argument subcommands: complete from live state.
  if (done.length === 1) {
    if (done[0] === "pair" || done[0] === "deny") return build(dynamic.pending());
    if (done[0] === "remove") return build(dynamic.owners());
  }

  // `group` grammar: `group add <id> [--no-mention] [--allow a,b]` | `group rm <id>`.
  // The <id> for `add` is a free-form chat id (nothing to offer), but `rm`
  // completes configured group ids and the flags autocomplete after the id.
  if (done[0] === "group" && done.length >= 2) {
    if (done[1] === "rm" && done.length === 2) return build(dynamic.groups());
    if (done[1] === "add" && done.length >= 3 && done[done.length - 1] !== "--allow") {
      const used = new Set(done.slice(3));
      return build(["--no-mention", "--allow"].filter((flag) => !used.has(flag)));
    }
    return null; // the `group add` id position, or `--allow`'s free-form value
  }

  // Static grammar walk along the already-typed tokens.
  let node: CompletionNode | null = TELEGRAM_ARGS;
  for (const token of done) {
    if (node === null || !(token in node)) return null; // terminal reached, or an unknown/free token
    node = node[token];
  }
  if (node === null) return null; // current position takes a free-form value
  const help = done.length === 0 ? SUBCOMMAND_HELP : done.length === 1 && done[0] === "set" ? SET_KEY_HELP : undefined;
  return build(Object.keys(node), help);
}

const BLOCK_PING_DELAY_MS = 2_000;
const THINKING_LEVELS: Record<string, true> = {
  inherit: true,
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
};
/** Session commands executed by the owning session; `/session` is answered by the session card instead. */
const LOCAL_SESSION_COMMANDS: ReadonlySet<string> = new Set(["stop", "context", "compact", "model", "thinking", "retry", "rename"]);

/** Recover the exact Telegram responder for the agent turn that is about to start. */
export function parseTelegramPromptTarget(prompt: string): PromptTarget | undefined {
  const open = /<telegram-message\s+([^>]+)>/.exec(prompt);
  if (!open) return undefined;
  const attr = (name: string): string | undefined => new RegExp(`${name}="([^"]*)"`).exec(open[1])?.[1];
  const responderId = attr("from_id");
  const chatId = attr("chat_id");
  const chatType = attr("chat_type");
  if (!responderId || !chatId || !chatType) return undefined;
  const rawThread = attr("thread_id");
  const threadId = rawThread == null ? undefined : Number(rawThread);
  if (rawThread != null && !Number.isInteger(threadId)) return undefined;
  return { responderId, chatId, chatType, ...(threadId == null ? {} : { threadId }) };
}

/**
 * Build a Telegram prompt target from a resolved notify destination so a local
 * (terminal-originated) away/always run can route its `ask` questions to the
 * paired owner. Returns undefined when there is no single paired owner, or when
 * the owner would not be authorized to answer a prompt in that chat — in which
 * case the caller leaves the native terminal `ask` untouched.
 */
export function buildPromptTarget(
  dest: { chatId: string; threadId?: number } | undefined,
  access: Access,
): PromptTarget | undefined {
  if (!dest) return undefined;
  const responderId = pairedOwnerId(access);
  if (!responderId) return undefined;
  const chatType = isDmChat(dest.chatId) ? "private" : "supergroup";
  const target: PromptTarget = {
    responderId,
    chatId: dest.chatId,
    chatType,
    ...(dest.threadId == null ? {} : { threadId: dest.threadId }),
  };
  return canAnswerPrompt(target.responderId, target.chatId, target.chatType, access) ? target : undefined;
}

/** One place a question can be shown. `run` resolves with a decision, or undefined when the surface gave up (expired, dismissed by a sibling win) without deciding. */
export interface AskSurface<R> {
  run(signal: AbortSignal): Promise<R | undefined>;
}

type AskSurfaceName = "terminal" | "telegram";
type AskToolResult = { content: ContentBlock[]; isError?: true };
type AskDecision = { result: AskToolResult; answeredBy?: AskSurfaceName };
type AskSurfaceState = Record<AskSurfaceName, boolean>;
type AskSurfaceErrors = Partial<Record<AskSurfaceName, string>>;

/** Keep answer text compatible while making delivery and answer provenance
 * machine-readable at the start of every telegram_ask result. */
function withAskProvenance(
  result: AskToolResult,
  posted: AskSurfaceState,
  answeredBy: AskSurfaceName | undefined,
  surfaceErrors: AskSurfaceErrors,
): AskToolResult {
  const postedSurfaces = (["terminal", "telegram"] as const).filter((surface) => posted[surface]);
  const errors = {
    ...(surfaceErrors.terminal === undefined ? {} : { terminal: surfaceErrors.terminal }),
    ...(surfaceErrors.telegram === undefined ? {} : { telegram: surfaceErrors.telegram }),
  };
  const lines = [
    `Ask provenance: ${JSON.stringify({
      posted: postedSurfaces,
      ...(answeredBy === undefined ? {} : { answeredBy }),
      errors,
    })}`,
    ...(surfaceErrors.terminal === undefined
      ? []
      : [`SURFACE ERROR [terminal]: ${surfaceErrors.terminal}`]),
    ...(surfaceErrors.telegram === undefined
      ? []
      : [`SURFACE ERROR [telegram]: ${surfaceErrors.telegram}`]),
  ];
  const first = result.content[0];
  if (first?.type === "text") lines.push(first.text);
  return {
    ...result,
    content: [
      { type: "text", text: lines.join("\n") },
      ...(first?.type === "text" ? result.content.slice(1) : result.content),
    ],
  };
}

/**
 * Present the same question on several surfaces at once (the terminal picker and
 * Telegram) and take whichever decides first, aborting the rest. A surface that
 * resolves `undefined` gave up without deciding and is ignored while another
 * surface is still live; a surface that rejects is reported via `onSurfaceError`
 * and also treated as gave-up so a working sibling still wins. `onExhausted(aborted)`
 * supplies the result when every surface merely expired (`aborted` false) or the
 * parent turn was cancelled (`aborted` true); if the surfaces are exhausted and at
 * least one rejected, the race rejects with that error rather than reporting a bland
 * expiry — so a broken Telegram send is surfaced when it was the only path. Losing
 * surfaces are aborted with {@link PROMPT_SUPERSEDED} so they can tell "answered
 * elsewhere" apart from a genuine task-stop abort, and a parent abort settles the
 * race BEFORE the surfaces observe it so an abort-driven `undefined` is never misread
 * as a user answer.
 */
export async function raceAskSurfaces<R>(
  surfaces: AskSurface<R>[],
  onExhausted: (aborted: boolean) => R,
  signal?: AbortSignal,
  onSurfaceError?: (err: unknown) => void,
): Promise<R> {
  if (surfaces.length === 0) return onExhausted(signal?.aborted ?? false);
  const ac = new AbortController();
  return await new Promise<R>((resolve, reject) => {
    let settled = false;
    let live = surfaces.length;
    let lastError: unknown;
    let sawError = false;
    const stop = (abortReason: unknown): void => {
      settled = true;
      signal?.removeEventListener("abort", onParentAbort);
      ac.abort(abortReason);
    };
    const win = (res: R): void => {
      if (settled) return;
      stop(PROMPT_SUPERSEDED);
      resolve(res);
    };
    const gaveUp = (): void => {
      if (settled) return;
      live -= 1;
      if (live > 0) return;
      stop(PROMPT_SUPERSEDED);
      if (sawError) reject(lastError);
      else resolve(onExhausted(false));
    };
    function onParentAbort(): void {
      if (settled) return;
      stop(signal?.reason);
      resolve(onExhausted(true));
    }
    if (signal) {
      if (signal.aborted) {
        stop(signal.reason);
        resolve(onExhausted(true));
        return;
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
    for (const surface of surfaces) {
      surface.run(ac.signal).then(
        (res) => (res === undefined ? gaveUp() : win(res)),
        (err) => {
          if (settled) return;
          sawError = true;
          lastError = err;
          onSurfaceError?.(err);
          gaveUp();
        },
      );
    }
  });
}

/** Active Telegram turns outrank the optional notify destination. */
export function approvalPingTarget(
  telegramActive: boolean,
  activeTarget: { chatId: string; threadId?: number } | undefined,
  awayTarget: { chatId: string; threadId?: number } | undefined,
): { chatId: string; threadId?: number } | undefined {
  return telegramActive ? activeTarget : awayTarget;
}


export interface DoctorCheck {
  label: string;
  run: () => string | readonly string[] | Promise<string | readonly string[]>;
}

/** Run every diagnostic independently so one broken subsystem cannot hide the rest. */
export async function collectDoctorReport(checks: readonly DoctorCheck[]): Promise<string[]> {
  const lines = ["Telegram doctor"];
  for (const check of checks) {
    try {
      const result = await check.run();
      lines.push(...(typeof result === "string" ? [result] : result));
    } catch (err) {
      lines.push(`${check.label}: probe failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return lines;
}

async function inspectStateFile(name: string, parseJson: boolean): Promise<string> {
  const file = statePath(name);
  try {
    const info = await stat(file);
    const mode = info.mode & 0o777;
    let suffix = `mode 0${mode.toString(8)}${mode & 0o077 ? " INSECURE" : " ok"}`;
    if (parseJson) {
      try {
        JSON.parse(await readFile(file, "utf8"));
        suffix += " · JSON ok";
      } catch {
        suffix += " · INVALID JSON";
      }
    }
    return `${name}: ${suffix}`;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return `${name}: missing`;
    throw err;
  }
}

async function executableAvailable(executable: string): Promise<boolean> {
  const candidates = isAbsolute(executable) || executable.includes("/")
    ? [resolve(executable)]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, executable));
  for (const candidate of candidates) {
    try {
      await fsAccess(candidate, constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
}
function promptTargetFromMessage(message: TgMessage): PromptTarget | undefined {
  if (!message.from) return undefined;
  return {
    responderId: String(message.from.id),
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    ...(message.is_topic_message && message.message_thread_id != null ? { threadId: message.message_thread_id } : {}),
  };
}




function errorResult(text: string): { content: ContentBlock[]; isError: true } {
  return { content: [{ type: "text", text }], isError: true };
}



export default function telegramExtension(pi: ExtensionAPI): void {
  const T = pi.typebox.Type;
  const log = pi.logger;
  const warn = (m: string): void => log.warn(`[telegram] ${m}`);

  let access: Access = defaultAccess();
  let token = "";
  let botUsername = "";
  let botHasTopics: boolean | undefined; // getMe.has_topics_enabled — undefined until first getMe, or on older servers that omit the field
  let botAllowsUserTopics: boolean | undefined; // getMe.allows_users_to_create_topics — when true, a command typed outside a topic spawns a stray DM topic
  let lastCtx: ExtensionContext | undefined;
  let lockRetryTimer: NodeJS.Timeout | undefined;
  let ownTopic: { threadId: number; name: string } | undefined;
  const topicNameSync = new TopicNameSync();
  let syncedTopicName: string | undefined;
  let ownSpace: { workspaceId: string; label: string; terminalIds: string[] } | undefined;
  /** herdr agent name for this session, when herdr named this pane. */
  let ownAgentName: string | undefined;
  let stopWatch: (() => void) | undefined;
  let stopDmWatch: (() => void) | undefined;
  let stopLockBeat: (() => void) | undefined;
  let activePromptTarget: PromptTarget | undefined;
  let savedPromptTools: string[] | undefined;
  let compacting = false;
  const poller = new Poller();
  const outbound = new Outbound(() => access, log);
  const deliveries = new DeliveryReporter(
    (method, payload) => tg(token, method, payload),
    () => effectiveDeliveryStatus(loadAccess(warn)) === "all",
    log,
  );
  const inbound = new InboundDelivery({
    getAccess: () => loadAccess(warn),
    getToken: () => token,
    isBusy: () => lastCtx ? !lastCtx.isIdle() : false,
    sendUserMessage: (content, options) => pi.sendUserMessage(content, options),
    markActive: (chatId, threadId) => outbound.markActive(chatId, threadId),
    reportDelivery: async (message, state, detail) => {
      await deliveries.report(message, state, detail);
      // The receipt reaction means "omp has this", so it waits for the same
      // confirmed acceptance the status message reports. A synthetic card
      // action is not a person's message and never gets one.
      if (state !== "accepted" || message.bridge_callback_id || message.message_id == null) return;
      const current = loadAccess(warn);
      const chatId = String(message.chat.id);
      if (effectiveDeliveryStatus(current) === "reactions") {
        await outbound.markSeen(chatId, messageThreadId(message), message.message_id);
        return;
      }
      if (current.ackReaction) await outbound.react(chatId, message.message_id, current.ackReaction).catch(() => {});
    },
    log,
  });
  const runLifecycle = new RunLifecycle(outbound, () => loadAccess(warn), log);
  let sessionPhase: SessionStatusSnapshot["state"] = "idle";
  let lastActivityAt = Date.now();
  const sessionCards = new SessionCardController({
    getAccess: () => loadAccess(warn),
    callTelegram: (method, payload) => tg(token, method, payload),
    warn,
  });
  const spawnController = new SpawnController({
    getAccess: () => loadAccess(warn),
    callTelegram: (method, payload) => tg(token, method, payload),
    warn,
  });
  const promptController = new TelegramPromptController({
    callTelegram: (method, payload) => tg(token, method, payload),
    authorize: (responderId, chatId, chatType) => canAnswerPrompt(responderId, chatId, chatType, loadAccess(warn)),
    resolveAnswer: (message) => inbound.transcribeReply(message),
  });
  const notified = new Set<string>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const waitingInputs = new Set<string>();
  const blockedPings = new BlockedPings({
    send: (chatId, text, threadId) => outbound.send(chatId, text, { threadId }).then((ids) => ids[0]),
    edit: (chatId, messageId, text) =>
      tg(token, "editMessageText", { chat_id: chatId, message_id: messageId, text }).then(
        () => undefined,
        () => undefined,
      ),
    schedule: (cb, ms) => {
      const timer = setTimeout(cb, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    delayMs: BLOCK_PING_DELAY_MS,
    resumedText: () => `[ANSWERED] omp resumed in ${basename(process.cwd())}`,
    onError: (err) => log.debug(`[telegram] blocked ping failed: ${String(err)}`),
  });
  const lockPath = statePath("bot.lock");
  const bridgeHost: BridgeHost = {
    isDaemon: false,
    selfPid: process.pid,
    token: () => token,
    botUsername: () => botUsername,
    botHasTopics: () => botHasTopics,
    botAllowsUserTopics: () => botAllowsUserTopics,
    ownThreadId: () => ownTopic?.threadId,
    sessionIdentity: () => ({
      sessionId: lastCtx?.sessionManager.getSessionId(),
      sessionFile: lastCtx?.sessionManager.getSessionFile(),
    }),
    callTelegram: (method, payload) => tg(token, method, payload),
    warn,
    log,
    spawnController,
    sessionCards,
    promptController,
    handleSessionCommand: (msg, parsed, options) => handleCommand(msg, parsed, options),
    reportDelivery: (message, state, detail) => deliveries.report(message, state, detail),
    deliverLocal: async (msg) => {
      access = loadAccess(warn);
      await inbound.deliver(msg);
      if (lastCtx) void updateSessionStatus(lastCtx);
    },
  };
  const administration = new AccessAdministration({
    getToken: () => token || resolveToken(),
    onAccessChanged: (current) => {
      access = current;
      checkTopicName();
      ensureDaemon(warn);
    },
    onTokenChanged: (nextToken, me) => {
      token = nextToken;
      botUsername = me.username ?? "";
      botHasTopics = me.has_topics_enabled;
      botAllowsUserTopics = me.allows_users_to_create_topics;
      outbound.setToken(nextToken);
      ensureDaemon(warn);
    },
    start: (ctx) => startBot(ctx, true),
    configureTopics: (ctx, arg) => cmdTopics(ctx, arg),
    doctor: (ctx) => cmdDoctor(ctx),
    syncProfile: (current) => syncDaemonAskTool(current),
    refreshCommands: (previousOwnerId) => refreshBotCommands(previousOwnerId),
    warn,
  });

  async function updateSessionStatus(ctx: ExtensionContext, phase?: SessionStatusSnapshot["state"]): Promise<void> {
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    const current = loadAccess(warn);
    if (!bridgeEnabled(current)) return;
    if (phase) sessionPhase = waitingInputs.size > 0 && phase !== "idle" ? "waiting" : phase;
    lastActivityAt = Date.now();
    const usage = ctx.getContextUsage?.();
    const model = ctx.model ?? ctx.models?.current?.();
    const snapshot: SessionStatusSnapshot = {
      pid: process.pid,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      name: ownTopic?.name ?? basename(process.cwd()),
      cwd: process.cwd(),
      chatId: ownTopic ? current.topicsChat : undefined,
      threadId: ownTopic?.threadId,
      state: sessionPhase,
      model: model ? `${model.provider}/${model.id}` : undefined,
      thinking: pi.getThinkingLevel(),
      contextPercent: usage && usage.contextWindow > 0 ? usage.tokens * 100 / usage.contextWindow : undefined,
      pending: ctx.hasPendingMessages?.() ?? false,
      lastActivityAt,
    };
    await publishSessionStatus(snapshot, token ? bridgeHost.callTelegram : undefined)
      .catch((err) => warn(`session status update failed: ${String(err)}`));
  }
  outbound.setMissingThreadHandler(async (_chatId, threadId) => {
    if (!ownTopic || threadId !== ownTopic.threadId) return undefined;
    releaseThread(threadId, process.pid, warn);
    ownTopic = undefined;
    stopWatch?.();
    stopWatch = undefined;
    await ensureTopic(lastCtx);
    return bridgeHost.ownThreadId();
  });

  function bridgeEnabled(a: Access): boolean {
    return pi.getFlag("telegram") === true || process.env.OMP_TELEGRAM === "1" || a.enabled;
  }

  function daemonAskEnabled(a: Access): boolean {
    return a.profile === "daemon" && bridgeEnabled(a);
  }

  async function syncDaemonAskTool(a: Access): Promise<void> {
    const tools = pi.getActiveTools();
    const mounted = tools.includes("telegram_ask");
    const enabled = daemonAskEnabled(a);
    if (mounted === enabled) return;
    await pi.setActiveTools(enabled ? [...tools, "telegram_ask"] : tools.filter((name) => name !== "telegram_ask"));
  }

  function notifyOnce(ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" | "error"): void {
    if (notified.has(message)) return;
    notified.add(message);
    ctx?.ui.notify(message, level);
  }
  async function restorePromptTools(removeAsk = false): Promise<void> {
    activePromptTarget = undefined;
    const saved = savedPromptTools;
    const tools = saved ?? (removeAsk ? pi.getActiveTools() : undefined);
    savedPromptTools = undefined;
    if (!tools) return;
    const restored = removeAsk ? tools.filter((name) => name !== "telegram_ask") : tools;
    if (saved === undefined && restored.length === tools.length) return;
    await pi.setActiveTools(restored);
  }




  function onFatal(reason: string): void {
    stopLockBeat?.();
    stopLockBeat = undefined;
    warn(`poller stopped: ${reason}`);
    lastCtx?.ui.notify(`telegram: ${reason}`, "error");
    releaseLock(lockPath);
    if (reason.includes("409")) {
      const owner = readLockOwner(lockPath);
      if (owner && owner.pid !== process.pid) {
        const line = `live poll owner: pid ${owner.pid}${owner.name ? ` (session "${owner.name}")` : ""}`;
        warn(line);
        lastCtx?.ui.notify(`telegram: ${line}`, "warning");
      }
      void webhookConflictHint(token)
        .then((hint) => {
          if (!hint) return;
          warn(hint);
          lastCtx?.ui.notify(`telegram: ${hint}`, "warning");
        })
        .catch((err) => log.debug(`[telegram] webhook diagnosis failed: ${String(err)}`));
    }
    armLockRetry(lastCtx, false, 60_000);
  }

  async function acquireAndLaunch(ctx: ExtensionContext | undefined, announce: boolean): Promise<boolean> {
    if (poller.running) return true;
    if (daemonAlive(readDaemonState())) return false;
    const lock = acquireLock(lockPath, {
      identity: {
        name: ownTopic?.name ?? basename(process.cwd()),
        sessionId: lastCtx?.sessionManager.getSessionId(),
        sessionFile: lastCtx?.sessionManager.getSessionFile(),
      },
    });
    if (!lock.ok) {
      notifyOnce(
        ctx,
        `telegram: bot lock held by pid ${lock.holder}${lock.owner?.name ? ` (session "${lock.owner.name}")` : ""} — waiting (another omp session polls this token)`,
        "warning",
      );
      return false;
    }
    stopLockBeat?.();
    stopLockBeat = startLockHeartbeat(lockPath);
    try {
      const me = await tg<{ username: string; has_topics_enabled?: boolean; allows_users_to_create_topics?: boolean }>(token, "getMe");
      botUsername = me.username;
      botHasTopics = me.has_topics_enabled;
      botAllowsUserTopics = me.allows_users_to_create_topics;
      if (access.topicsChat && isDmChat(access.topicsChat) && botAllowsUserTopics === true) {
        notifyOnce(ctx, "telegram: your bot lets users create DM topics — disable it in @BotFather (Bot Settings) so /spawn and other commands don't leave stray topics.", "warning");
      }
    } catch (err) {
      const detail = err instanceof TgError && err.code === 401 ? "invalid bot token (401)" : `getMe failed — ${String(err)}`;
      ctx?.ui.notify(`telegram: ${detail} — run /telegram token <token>`, "error");
      stopLockBeat?.();
      stopLockBeat = undefined;
      releaseLock(lockPath);
      return true; // token/network problem — don't spin the lock retry
    }
    await syncBotCommands((method, payload) => tg(token, method, payload), pairedOwnerId(access));
    await ensureControlTopic(ctx);
    outbound.setToken(token);
    poller.start(token, (update) => handleUpdate(bridgeHost, update), onFatal, log);
    if (lockRetryTimer) {
      clearInterval(lockRetryTimer);
      lockRetryTimer = undefined;
    }
    log.info(`[telegram] polling as @${botUsername}`);
    if (announce) ctx?.ui.notify(`telegram: bridge running as @${botUsername}`, "info");
    return true;
  }

  function armLockRetry(ctx: ExtensionContext | undefined, announce: boolean, intervalMs = 30_000): void {
    if (lockRetryTimer) return;
    lockRetryTimer = setInterval(() => {
      if (poller.running) return;
      void acquireAndLaunch(ctx, announce).catch((err) => warn(`lock retry failed: ${String(err)}`));
    }, intervalMs);
    lockRetryTimer.unref?.();
  }

  async function startBot(ctx: ExtensionContext | undefined, announce = false): Promise<void> {
    if (poller.running) return;
    token = resolveToken();
    if (!token) {
      notifyOnce(ctx, "telegram: no bot token — run /telegram token <token>", "warning");
      return;
    }
    const daemon = ensureDaemon(warn);
    outbound.setToken(token); // outbound (telegram_send/react, idle pings) works even when another session holds the poll lock
    await ensureTopic(ctx);
    await captureOwnSpace(ctx);
    const claim = claimDmOwner(
      threadEntry(ctx, process.cwd(), ownTopic?.name ?? basename(process.cwd())),
      { force: process.env.OMP_TELEGRAM_DM_OWNER === "1" },
      warn,
    );
    if (claim.ok) startDmWatch();
    else
      log.debug(
        `[telegram] untopiced DMs pinned to "${claim.owner.name}" (pid ${claim.owner.pid}) — this session will not receive them`,
      );
    const launched = daemon === "alive" || daemon === "spawned" ? false : await acquireAndLaunch(ctx, announce);
    if (!launched) armLockRetry(ctx, announce);
  }

  async function stopBot(): Promise<void> {
    topicNameSync.stop();
    syncedTopicName = undefined;
    stopLockBeat?.();
    stopLockBeat = undefined;
    stopDmWatch?.();
    stopDmWatch = undefined;
    poller.stop();
    releaseLock(lockPath);
    if (lockRetryTimer) {
      clearInterval(lockRetryTimer);
      lockRetryTimer = undefined;
    }
    await outbound.shutdown();
    stopWatch?.();
    stopWatch = undefined;
    ownTopic = undefined;
  }

  /** Create one persistent owner-DM home for global bridge/herdr commands. */
  async function ensureControlTopic(ctx?: ExtensionContext): Promise<void> {
    access = loadAccess(warn);
    if (botHasTopics === false && access.topicsChat === pairedOwnerId(access) && access.controlThreadId == null) {
      notifyOnce(ctx, "telegram: control topic unavailable until DM forum-topic mode is enabled in @BotFather", "warning");
    }
    try {
      await ensureBridgeControlTopic(bridgeHost);
      access = loadAccess(warn);
    } catch (err) {
      warn(`could not create control topic: ${String(err)}`);
      ctx?.ui.notify(`telegram: control topic creation failed — ${String(err)}`, "warning");
    }
  }

  async function captureOwnSpace(ctx?: ExtensionContext): Promise<void> {
    if (ownSpace || process.env.HERDR_ENV !== "1") return;
    const sessionFile = ctx?.sessionManager.getSessionFile();
    const workspaceId = process.env.HERDR_WORKSPACE_ID;
    if (sessionFile && !ownAgentName) {
      // Independent of the space lookup below: the agent name is what names this
      // session's topic, and it must survive a space snapshot that fails.
      ownAgentName = await agentNameForSession(sessionFile).catch((err) => {
        warn(`could not read this pane's herdr agent name: ${String(err)}`);
        return undefined;
      });
    }
    try {
      const space =
        (sessionFile ? await findSessionSpace(sessionFile) : undefined) ??
        (workspaceId ? (await listControlSpaces()).find((candidate) => candidate.workspaceId === workspaceId) : undefined);
      if (!space) {
        warn("could not identify the current herdr space; stale-topic auto-resume will be unavailable");
        return;
      }
      ownSpace = { workspaceId: space.workspaceId, label: space.label, terminalIds: space.terminalIds };
    } catch (err) {
      warn(`could not snapshot current herdr space; stale-topic auto-resume will be unavailable: ${String(err)}`);
    }
  }

  function threadEntry(ctx: ExtensionContext | undefined, cwd: string, name: string, claimedAt = Date.now()): ThreadEntry {
    const sessionId = ctx?.sessionManager.getSessionId();
    const sessionFile = ctx?.sessionManager.getSessionFile();
    return {
      pid: process.pid,
      cwd,
      name,
      claimedAt,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionFile ? { sessionFile } : {}),
      ...(ownSpace
        ? {
            workspaceId: ownSpace.workspaceId,
            workspaceLabel: ownSpace.label,
            workspaceTerminalIds: ownSpace.terminalIds,
          }
        : {}),
    };
  }

  function desiredTopicName(): string {
    return topicName(pi.getSessionName(), sessionTopicTitle(ownAgentName, ownSpace?.label, process.cwd()));
  }

  /** Never hold up routing or agent_end for an optional Telegram title edit. */
  async function syncTopicName(force = false): Promise<void> {
    const current = loadAccess(warn);
    const mode = current.topicsNames ?? "space";
    if (ownTopic) topicNameSync.configure(mode, checkTopicName);
    if (!ownTopic || !current.topicsChat || !token || (isDmChat(current.topicsChat) && botHasTopics === false)) return;
    const desired = mode === "session" ? desiredTopicName() : sessionTopicTitle(ownAgentName, ownSpace?.label, process.cwd());
    if (mode === "session" && !force && desired === syncedTopicName) return;
    const topic = ownTopic;
    const chatId = current.topicsChat;
    if (await topicNameSync.check(chatId, topic, desired, (method, payload) => tg(token, method, payload), log)) {
      if (ownTopic === topic && access.topicsChat === chatId) syncedTopicName = desired;
    }
  }

  function checkTopicName(): void {
    void syncTopicName().catch((err) => warn(`topic name check failed: ${String(err)}`));
  }

  function startTopicNameSync(): void {
    topicNameSync.watchSettings(checkTopicName, log);
    syncedTopicName = undefined;
    checkTopicName();
  }
  /** Consume DMs spooled to this session while it owns dm-owner.json. */
  function startDmWatch(): void {
    stopDmWatch?.();
    stopDmWatch = watchRoute(
      DM_ROUTE_KEY,
      (message) => processLocal(message),
      log,
      () => loadDmOwner(warn)?.pid === process.pid,
      (message, state, detail) => state === "accepted" ? undefined : deliveries.report(message, state, detail),
    );
  }

  /** Refresh durable routing identities after turns and session navigation. */
  function refreshTopicClaim(ctx: ExtensionContext): void {
    if (ownTopic && access.topicsChat) {
      const current = loadRegistry(warn).threads[String(ownTopic.threadId)];
      if (current?.pid === process.pid) {
        claimThread(
          access.topicsChat,
          ownTopic.threadId,
          threadEntry(ctx, process.cwd(), ownTopic.name, current.claimedAt),
          warn,
        );
      }
    }
    const dmOwner = loadDmOwner(warn);
    if (dmOwner?.pid === process.pid) {
      claimDmOwner(threadEntry(ctx, dmOwner.cwd, dmOwner.name, dmOwner.claimedAt), {}, warn);
    }
  }

  /**
   * The target, or why every rung declined (#72).
   *
   * `declines` exists because the refusal callers used to get —
   * "no active telegram chat" — is true and unactionable: it cannot separate
   * "topics are off" from "a live claim exists but its session identity is not
   * mine", and those want opposite responses. Measured on conductor#882: that
   * ambiguity cost two 300-second arming attempts and a five-hour delivery hold
   * while a matching claim sat in the registry the whole time.
   *
   * Counts, never ids. `resolveProjectTopicId`'s rule holds here too: a log line
   * is a place ids leak from.
   */
  interface TargetResolution {
    target?: ResolvedToolTarget;
    declines: readonly string[];
  }

  function resolveTarget(
    ctx: ExtensionContext | undefined,
    currentAccess: Access = loadAccess(warn),
  ): TargetResolution {
    const declines: string[] = [];
    const active = outbound.lastTarget();
    if (active) return { target: { ...active, source: "active inbound" }, declines: [] };
    declines.push("nothing inbound this turn");

    if (ownTopic && currentAccess.topicsChat) {
      return {
        target: { chatId: currentAccess.topicsChat, threadId: ownTopic.threadId, source: "session topic" },
        declines: [],
      };
    }
    declines.push(currentAccess.topicsChat ? "this session owns no topic" : "topics are off");

    const current = ctx ?? lastCtx;
    const identity = {
      sessionId: current?.sessionManager?.getSessionId(),
      sessionFile: current?.sessionManager?.getSessionFile(),
    };
    const hasIdentity = Boolean(identity.sessionId || identity.sessionFile);
    if (currentAccess.topicsChat) {
      const registry = loadRegistry(warn);
      if (registry.chatId === currentAccess.topicsChat) {
        const entries = Object.entries(registry.threads);
        for (const [threadId, entry] of entries) {
          const belongs = hasIdentity ? sameSession(entry, identity) : entry.pid === process.pid;
          if (belongs) {
            return {
              target: { chatId: currentAccess.topicsChat, threadId: Number(threadId), source: "topic registry" },
              declines: [],
            };
          }
        }
        // The case #882 could not diagnose, and the reason this whole list
        // exists: claims are present, so the registry is fine and the bridge has
        // run — the mismatch is identity, which points at a resumed session or a
        // plugin too old to compare session files.
        declines.push(
          entries.length === 0
            ? "topic registry carries no claims"
            : `topic registry has ${entries.length} claim(s), none matching this session's ` +
              `${hasIdentity ? "identity" : "pid (no session identity available)"}`,
        );
      } else {
        declines.push("topic registry names a different chat");
      }
    }

    const dmOwner = loadDmOwner(warn);
    const dmChat = pairedOwnerId(currentAccess);
    const ownsDm = dmOwner && (hasIdentity ? sameSession(dmOwner, identity) : dmOwner.pid === process.pid);
    if (dmOwner && dmChat && ownsDm) return { target: { chatId: dmChat, source: "DM owner" }, declines: [] };
    declines.push(dmOwner === undefined ? "no DM owner pinned" : "DM owner is another session");
    return { declines };
  }

  function logTargetFallback(tool: string, resolved: ResolvedToolTarget | undefined): void {
    if (resolved && resolved.source !== "active inbound") {
      log.debug(`[telegram] ${tool} target resolved from ${resolved.source}`);
    }
  }

  /** One line per failed call, naming every rung and why it declined (#72). */
  function targetFailureDetail(tool: string, declines: readonly string[]): string {
    return `[telegram] ${tool} found no target: ${declines.join("; ")}`;
  }

  /**
   * Claim this session's forum topic once. Exact saved-session identity wins.
   * A missing remote topic is forgotten and replaced; otherwise create a topic.
   */
  async function ensureTopic(ctx?: ExtensionContext): Promise<void> {
    if (!access.topicsChat || !token || ownTopic) return;
    // Blast-radius cap (#68): a process launched to BE the daemon is not a
    // conversation and must never own a human-visible topic. `ensureDaemon` now
    // refuses to launch anything that cannot run `daemon.ts`, so this should be
    // unreachable — it is here because the cost of being wrong was 83 permanent
    // topics, and a marker the launcher sets is cheaper than trusting that the
    // launcher is always right.
    if (process.env.OMP_TELEGRAM_DAEMON_CHILD === "1") return;
    // DM host with forum-topic mode provably off: skip creation (createForumTopic
    // would just fail) and run untopiced with an actionable hint. Only an explicit
    // false blocks — undefined (older server / field absent) still attempts create.
    if (isDmChat(access.topicsChat) && botHasTopics === false) {
      const m = "telegram: your bot's DM forum-topic mode is off — enable it in @BotFather (Bot Settings), then rerun /telegram topics on. Running untopiced for now.";
      warn(m);
      ctx?.ui.notify(m, "warning");
      ownTopic = undefined;
      stopWatch = undefined;
      return;
    }
    const cwd = process.cwd();
    let name = basename(cwd);
    try {
      await captureOwnSpace(ctx);
      const sessionNames = loadAccess(warn).topicsNames === "session";
      name = sessionNames ? desiredTopicName() : sessionTopicTitle(ownAgentName, ownSpace?.label, cwd);
      const r = loadRegistry(warn);
      const sessionId = ctx?.sessionManager.getSessionId();
      const sessionFile = ctx?.sessionManager.getSessionFile();
      const existing = findAdoptableThread(r, cwd, sessionId, sessionFile);
      if (existing && (existing[1].pid === process.pid || !isAlive(existing[1].pid))) {
        const threadId = Number(existing[0]);
        name = existing[1].name;
        claimThread(access.topicsChat, threadId, threadEntry(ctx, cwd, name, existing[1].claimedAt), warn);
        try {
          // A group-hosted topic may have been parked (closed) by tidy on the last
          // exit; reopen it. Already-open topics reject with TOPIC_NOT_MODIFIED and a
          // genuinely deleted one still surfaces via isMissingThreadError below.
          if (!isDmChat(access.topicsChat)) {
            await tg(token, "reopenForumTopic", { chat_id: access.topicsChat, message_thread_id: threadId }).catch(() => {});
          }
          await tg(token, "sendMessage", {
            chat_id: access.topicsChat,
            message_thread_id: threadId,
            text: `📂 ${name} — omp session reattached (pid ${process.pid})`,
          });
          ownTopic = { threadId, name };
        } catch (err) {
          if (!isMissingThreadError(err)) {
            claimThread(access.topicsChat, threadId, existing[1], warn);
            throw err;
          }
          releaseThread(threadId, process.pid, warn);
          warn(`saved topic #${threadId} no longer exists in Telegram; creating a replacement`);
        }
      } else if (existing && !sessionNames) {
        name = `${name}-${process.pid}`;
      }
      if (!ownTopic) {
        if (sessionNames) name = availableTopicName(desiredTopicName(), loadRegistry(warn));
        const topic = await tg<{ message_thread_id: number }>(token, "createForumTopic", { chat_id: access.topicsChat, name });
        claimThread(access.topicsChat, topic.message_thread_id, threadEntry(ctx, cwd, name), warn);
        ownTopic = { threadId: topic.message_thread_id, name };
        await tg(token, "sendMessage", {
          chat_id: access.topicsChat,
          message_thread_id: topic.message_thread_id,
          text: `📂 ${name} — omp session attached (pid ${process.pid})`,
        }).catch(() => {});
      }
      stopWatch = watchRoute(ownTopic.threadId, (message) => processLocal(message), log, undefined,
        (message, state, detail) => state === "accepted" ? undefined : deliveries.report(message, state, detail));
      log.info(`[telegram] topic #${ownTopic.threadId} (${ownTopic.name}) claimed in chat ${access.topicsChat}`);
      startTopicNameSync();
    } catch (err) {
      warn(`could not claim topic: ${String(err)}`);
      ctx?.ui.notify(`telegram: topic claim failed — ${err instanceof TgError ? `${err.code} ${err.message}` : String(err)} (running untopiced)`, "warning");
      ownTopic = undefined;
      stopWatch = undefined;
    }
  }

  /**
   * Tidy this session's own topic on a clean exit when tidy mode is on: delete a
   * DM-hosted topic, close a group-hosted one. Reloads access so a flag flipped by
   * another session is honored. On any non-"missing" error the topic and its
   * registry entry are left untouched — behavior degrades to today's persist path.
   */
  async function tidyOwnTopic(): Promise<void> {
    const a = loadAccess(warn);
    const threadId = ownTopic?.threadId;
    if (!a.topicsTidy || threadId == null || !a.topicsChat || !token) return;
    stopWatch?.();
    stopWatch = undefined;
    let mode: "deleted" | "closed";
    try {
      mode = await tidyRemoteTopic(bridgeHost.callTelegram, a.topicsChat, threadId);
    } catch (err) {
      if (!isMissingThreadError(err)) {
        warn(`could not tidy topic #${threadId}: ${String(err)}`);
        return;
      }
      mode = "deleted"; // the remote topic is already gone — reconcile local state
    }
    if (mode === "deleted") {
      releaseThread(threadId, process.pid, warn);
      purgeRouteDir(threadId);
    }
    ownTopic = undefined;
  }



  async function commandReply(msg: TgMessage, text: string, useControlTopic = true): Promise<void> {
    await sendCommandMessage({
      access,
      callTelegram: (method, payload) => tg(token, method, payload),
      msg,
      text,
      useControlTopic,
      warn,
    });
  }
  function sessionContextFor(msg: TgMessage): ExtensionContext | undefined {
    if (!lastCtx) return undefined;
    if (!access.topicsChat) return lastCtx;
    if (!ownTopic || msg.message_thread_id !== ownTopic.threadId) return undefined;
    return lastCtx;
  }

  function startCompact(msg: TgMessage, instructions: string, ctx: ExtensionContext): void {
    if (compacting || !ctx.isIdle()) {
      void commandReply(msg, "This session is busy. Wait for it to finish or use /stop first.", false);
      return;
    }
    compacting = true;
    void (async () => {
      const before = ctx.getContextUsage();
      try {
        await ctx.compact(instructions || undefined);
        const after = ctx.getContextUsage();
        const detail =
          before?.tokens != null && after?.tokens != null
            ? ` Tokens: ${before.tokens} → ${after.tokens} (saved ${Math.max(0, before.tokens - after.tokens)}).`
            : "";
        await commandReply(msg, `Compaction complete.${detail}`, false);
      } catch (err) {
        await commandReply(msg, `Compaction failed: ${err instanceof Error ? err.message : String(err)}`, false);
      } finally {
        compacting = false;
        await updateSessionStatus(ctx, ctx.isIdle() ? "idle" : "running");
      }
    })();
  }

  function startModelChange(msg: TgMessage, spec: string, ctx: ExtensionContext): void {
    if (!ctx.isIdle()) {
      void commandReply(msg, "This session is busy. Wait for it to finish or use /stop first.", false);
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const apply = async (requested: string): Promise<void> => {
      if (lastCtx?.sessionManager.getSessionId() !== sessionId || !ctx.isIdle()) {
        await commandReply(msg, "The session changed or became busy; run /model again.", false);
        return;
      }
      const model = ctx.models.resolve(requested);
      if (!model) {
        await commandReply(msg, `Unknown or unavailable model: ${requested}`, false);
        return;
      }
      const ok = await pi.setModel(model);
      await commandReply(msg, ok ? `Model set to ${model.provider}/${model.id}.` : `No credentials are available for ${model.provider}/${model.id}.`, false);
      await updateSessionStatus(ctx);
    };

    if (spec) {
      void apply(spec);
      return;
    }
    const target = promptTargetFromMessage(msg);
    if (!target) {
      void commandReply(msg, "Cannot identify the Telegram user for this model picker.", false);
      return;
    }
    const models = ctx.models.list();
    if (models.length === 0) {
      void commandReply(msg, "No authenticated models are available in this session.", false);
      return;
    }
    const current = ctx.models.current();
    const options = models.map((model) => ({ label: `${model.provider}/${model.id}` }));
    const recommended = current ? models.findIndex((model) => model.provider === current.provider && model.id === current.id) : -1;
    void (async () => {
      try {
        const outcome = await promptController.ask(
          target,
          [{
            id: "model",
            question: "Choose the model for this omp session.",
            options,
            ...(recommended >= 0 ? { recommended } : {}),
          }],
        );
        if (outcome.status !== "answered") return;
        const answer = outcome.answers[0];
        const requested = answer.customInput ?? answer.selectedOptions[0];
        if (requested) await apply(requested);
      } catch (err) {
        await commandReply(msg, `Model picker failed: ${err instanceof Error ? err.message : String(err)}`, false);
      }
    })();
  }

  function startThinkingChange(msg: TgMessage, level: string, ctx: ExtensionContext): void {
    if (!ctx.isIdle()) {
      void commandReply(msg, "This session is busy. Wait for it to finish or use /stop first.", false);
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const apply = async (requested: string): Promise<void> => {
      if (lastCtx?.sessionManager.getSessionId() !== sessionId || !ctx.isIdle()) {
        await commandReply(msg, "The session changed or became busy; run /thinking again.", false);
        return;
      }
      const normalized = requested.toLowerCase();
      if (!Object.hasOwn(THINKING_LEVELS, normalized)) {
        await commandReply(msg, `Unknown thinking level: ${requested}. Choose: ${Object.keys(THINKING_LEVELS).join(", ")}`, false);
        return;
      }
      pi.setThinkingLevel(normalized as Parameters<typeof pi.setThinkingLevel>[0]);
      await commandReply(msg, `Thinking level set to ${normalized}.`, false);
      await updateSessionStatus(ctx);
    };
    if (level) {
      void apply(level);
      return;
    }
    const target = promptTargetFromMessage(msg);
    if (!target) {
      void commandReply(msg, "Cannot identify the Telegram user for this thinking picker.", false);
      return;
    }
    const levels = Object.keys(THINKING_LEVELS);
    const current = pi.getThinkingLevel();
    const recommended = current ? levels.indexOf(current) : -1;
    void (async () => {
      try {
        const outcome = await promptController.ask(
          target,
          [{
            id: "thinking",
            question: "Choose the thinking level for this omp session.",
            options: levels.map((value) => ({ label: value })),
            ...(recommended >= 0 ? { recommended } : {}),
          }],
        );
        if (outcome.status !== "answered") return;
        const answer = outcome.answers[0];
        const requested = answer.customInput ?? answer.selectedOptions[0];
        if (requested) await apply(requested);
      } catch (err) {
        await commandReply(msg, `Thinking picker failed: ${err instanceof Error ? err.message : String(err)}`, false);
      }
    })();
  }


  // Command + deliver tail for a topic message handled by this (owning) session.
  // Global control commands are intercepted by the poller before topic routing;
  // /stop reaches the owning session so it aborts the correct in-process turn.
  async function processLocal(msg: TgMessage): Promise<void> {
    await handleUpdate(bridgeHost, { update_id: msg.message_id, message: msg }, { routed: true });
  }




  // ---- inbound ------------------------------------------------------------


  async function handleCommand(
    msg: TgMessage,
    parsed: { name: string; args: string },
    options: { cardAction?: boolean } = {},
  ): Promise<boolean> {
    const { name: cmd, args } = parsed;
    if (!LOCAL_SESSION_COMMANDS.has(cmd)) return false;
    access = loadAccess(warn);
    if (access.dmPolicy === "disabled") return true;

    const senderId = String(msg.from?.id ?? "");
    const chatId = String(msg.chat.id);
    const ownerId = pairedOwnerId(access);
    // A card action arrives as a synthetic message the bridge already tied to
    // the paired owner's private card, so it carries owner authority into a
    // group-hosted topic that an ordinary group message never gets. Authority
    // is re-derived from freshly loaded state: ownership can have been handed
    // over or revoked between the bridge's check and this dispatch, and the
    // only target this session may act on is its own claimed topic.
    const ownTarget = chatId === access.topicsChat && ownTopic != null && msg.message_thread_id === ownTopic.threadId;
    const cardAuthority = options.cardAction === true && ownerId != null && senderId === ownerId && ownTarget;
    const owner = cardAuthority || isPairedOwnerDm(senderId, chatId, msg.chat.type, access);
    if (access.allowFrom.length > 1) {
      await commandReply(msg, "Control commands are locked because multiple paired users exist. Repair access locally.");
      return true;
    }
    if (ownerId && !owner) return true;

    if (cmd === "stop") {
      if (!owner) {
        await commandReply(msg, "Pair this DM locally before using control commands.", false);
      } else if (!msg.is_topic_message || msg.message_thread_id == null || !sessionContextFor(msg)) {
        await commandReply(msg, "Run /stop inside the omp topic you want to stop.", false);
      } else if (lastCtx && !lastCtx.isIdle()) {
        lastCtx.abort();
        await commandReply(msg, "Stopped.", false);
      } else {
        await commandReply(msg, "Idle — nothing to stop.", false);
      }
    } else if (cmd === "retry") {
      const ctx = owner ? sessionContextFor(msg) : undefined;
      if (!owner) await commandReply(msg, "Pair this DM locally before using session commands.", false);
      else if (!ctx) await commandReply(msg, "Run /retry inside the session topic that failed to deliver.", false);
      else if (args && args !== "uncertain") await commandReply(msg, "Use /retry, or /retry uncertain to resend uncertain deliveries (which may duplicate a message).", false);
      else {
        const result = await outbound.retryFailed(chatId, msg.message_thread_id, { includeUncertain: args === "uncertain" });
        await commandReply(msg, `Recovered ${result.sent} delivery(s). Failed: ${result.failed}. Uncertain: ${result.uncertain}.${result.uncertain ? " Check the chat first; /retry uncertain may duplicate a message that already arrived." : ""}`, false);
      }
    } else if (cmd === "context") {
      const ctx = owner ? sessionContextFor(msg) : undefined;
      if (!owner) await commandReply(msg, "Pair this DM locally before using session commands.", false);
      else if (!ctx) await commandReply(msg, "Run /context inside the omp session topic you want to inspect.", false);
      else {
        const model = ctx.model ?? ctx.models?.current?.();
        await commandReply(msg, formatContextUsage(ctx.getContextUsage?.(), model ? `${model.provider}/${model.id}` : undefined), false);
      }
    } else if (cmd === "compact") {
      const ctx = owner ? sessionContextFor(msg) : undefined;
      if (!owner) await commandReply(msg, "Pair this DM locally before using session commands.", false);
      else if (!ctx) await commandReply(msg, "Run /compact inside the omp session topic you want to compact.", false);
      else startCompact(msg, args, ctx);
    } else if (cmd === "model") {
      const ctx = owner ? sessionContextFor(msg) : undefined;
      if (!owner) await commandReply(msg, "Pair this DM locally before using session commands.", false);
      else if (!ctx) await commandReply(msg, "Run /model inside the omp session topic you want to change.", false);
      else startModelChange(msg, args, ctx);
    } else if (cmd === "rename") {
      await handleSessionRename(msg, args, {
        access,
        ownThreadId: ownTopic?.threadId,
        hasContext: sessionContextFor(msg) != null,
        getSessionName: () => pi.getSessionName(),
        setSessionName: (name) => pi.setSessionName(name),
        syncTopicName: checkTopicName,
        reply: (text) => commandReply(msg, text, false),
      });
    } else {
      const ctx = owner ? sessionContextFor(msg) : undefined;
      if (!owner) await commandReply(msg, "Pair this DM locally before using session commands.", false);
      else if (!ctx) await commandReply(msg, "Run /thinking inside the omp session topic you want to change.", false);
      else startThinkingChange(msg, args, ctx);
    }
    return true;
  }


  // ---- /telegram command --------------------------------------------------

  function dmOwnerStatus(): string {
    const owner = loadDmOwner(warn);
    if (!owner) return "DM owner: none — the polling session delivers its own DMs";
    return `DM owner: "${owner.name}" · pid ${owner.pid} (${isAlive(owner.pid) ? "live" : "stale"}) · ${owner.sessionFile ?? owner.sessionId ?? "no session identity"}`;
  }

  function showStatus(ctx: ExtensionContext): void {
    const a = loadAccess(warn);
    access = a;
    const lines = [
      `Bridge: ${bridgeStatus()}`,
      `Session poller: ${poller.running ? `running as @${botUsername || "?"}` : "stopped (this session defers to the lock holder)"}`,
      `Daemon: ${daemonStatus(loadAccess(warn))}`,
      `DM policy: ${a.dmPolicy} · autostart: ${a.enabled ? "on" : "off"}`,
      `Owner: ${pairedOwnerId(a) ?? (a.allowFrom.length > 1 ? `ambiguous (${a.allowFrom.join(", ")})` : "unpaired")}`,
      `Pending codes: ${Object.keys(a.pending).length ? Object.keys(a.pending).join(", ") : "none"}`,
      `Groups: ${Object.keys(a.groups).length ? Object.keys(a.groups).join(", ") : "none"}`,
      // Report what is in force, not what the key says: under a daemon profile
      // the streaming value is overridden, and "off" would have been read as
      // "silent" when it only ever meant "no live preview".
      `Streaming: ${STREAMING_LABEL[String(effectiveStreaming(a))]} · profile: ${a.profile ?? "default"} · deliverAs: ${a.deliverAs ?? "followUp"} · chunkMode: ${a.chunkMode ?? "newline"} · replyTo: ${a.replyToMode ?? "first"}`,
      `Rich messages: ${a.richMessages ?? "off"}`,
      `Notify: ${a.notifyMode ?? "off"}${a.notifyChat ? ` · chat ${a.notifyChat}` : ""}`,
      `Voice transcription: ${a.transcribeCommand?.length ? a.transcribeCommand.join(" ") : "off"}`,
      `Control topic: ${a.controlThreadId != null ? `#${a.controlThreadId}` : "not attached"}`,
    ];
    const reg = loadRegistry(warn);
    const liveSessions = Object.values(reg.threads).filter((e) => isAlive(e.pid)).length;
    const dmMode = a.topicsChat && isDmChat(a.topicsChat) ? ` · DM topic-mode: ${botHasTopics === undefined ? "?" : botHasTopics ? "on" : "off"}` : "";
    lines.push(
      `Topics: ${a.topicsChat ?? "off"}${ownTopic ? ` · this session: #${ownTopic.threadId} (${ownTopic.name})` : ""}${dmMode} · sessions: ${liveSessions}/${Object.keys(reg.threads).length}`,
    );
    lines.push(dmOwnerStatus());
    try {
      const owner = readLockOwner(lockPath);
      if (owner) {
        lines.push(
          `Lock: pid ${owner.pid}${owner.name ? ` (session "${owner.name}")` : ""} · heartbeat ${Math.round((Date.now() - statSync(lockPath).mtimeMs) / 1000)}s ago`,
        );
      }
    } catch {
      /* no lock file */
    }
    ctx.ui.notify(lines.join("\n"), "info");
  }
  /**
   * Who is actually polling, taken from the lock rather than from liveness. A
   * daemon stays alive while it backs off after releasing the lock, so "the
   * daemon process exists" is not the same claim as "Telegram is being polled".
   */
  function bridgeStatus(): string {
    if (poller.running) return `running · this session polls as @${botUsername || "?"}`;
    const owner = readLockOwner(lockPath);
    if (!owner || !isAlive(owner.pid)) return "stopped · nothing holds the poll lock";
    if (owner.pid === process.pid) return "stopped · this session holds the lock but is not polling";
    const daemon = readDaemonState();
    if (daemon && daemon.pid === owner.pid) return `running · the daemon polls (pid ${owner.pid})`;
    return `running · another omp session polls (pid ${owner.pid}${owner.name ? ` "${owner.name}"` : ""})`;
  }


  function daemonStatus(currentAccess: Access): string {
    const state = readDaemonState();
    if (state && daemonAlive(state)) {
      const uptime = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
      return `pid ${state.pid} · v${state.version} · up ${uptime}s`;
    }
    return daemonDisableReason(currentAccess, resolveToken()) ?? (state ? `stale pid ${state.pid}` : "not running");
  }

  async function waitForDaemonExit(pid: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (isAlive(pid) && Date.now() < deadline) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, 50);
      timer.unref?.();
      await promise;
    }
  }

  async function cmdDaemon(ctx: ExtensionContext, arg: string): Promise<void> {
    const action = arg.trim() || "status";
    const state = readDaemonState();
    if (action === "status") {
      ctx.ui.notify(`telegram daemon: ${daemonStatus(loadAccess(warn))}\nLog: ${statePath("daemon.log")}`, "info");
      return;
    }
    if (action !== "restart" && action !== "stop") {
      ctx.ui.notify("usage: /telegram daemon status | restart | stop", "warning");
      return;
    }
    if (state && daemonAlive(state)) {
      try {
        process.kill(state.pid, "SIGTERM");
      } catch (err) {
        ctx.ui.notify(`telegram: could not stop daemon pid ${state.pid} — ${String(err)}`, "error");
        return;
      }
      if (action === "restart") await waitForDaemonExit(state.pid);
    }
    if (action === "stop") {
      ctx.ui.notify(state ? `telegram: daemon pid ${state.pid} stopping; session fallback will take over` : "telegram: daemon is not running", "info");
      return;
    }
    const result = ensureDaemon(warn);
    ctx.ui.notify(`telegram: daemon restart ${result} — ${daemonStatus(loadAccess(warn))}`, result === "failed" ? "error" : "info");
  }

  async function cmdDoctor(ctx: ExtensionContext): Promise<void> {
    const currentAccess = loadAccess(warn);
    const currentToken = resolveToken();
    const checks: DoctorCheck[] = [
      {
        label: "Token",
        run: async () => {
          if (!currentToken) return "Token: missing";
          const me = await tg<{ username: string; has_topics_enabled?: boolean; allows_users_to_create_topics?: boolean }>(currentToken, "getMe");
          // Doctor is often the first Telegram call a daemon-fronted session
          // makes, so record what it learned instead of leaving `/telegram
          // status` reporting an unknown DM topic mode.
          botUsername = me.username;
          botHasTopics = me.has_topics_enabled;
          botAllowsUserTopics = me.allows_users_to_create_topics;
          const topicMode = me.has_topics_enabled === undefined ? "unknown" : me.has_topics_enabled ? "on" : "off";
          const userTopics = me.allows_users_to_create_topics ? " · users can create DM topics (disable in @BotFather)" : "";
          return `Token: present · getMe ok @${me.username} · DM topics ${topicMode}${userTopics}`;
        },
      },
      {
        label: "Webhook",
        run: async () => currentToken ? `Webhook: ${(await webhookConflictHint(currentToken)) ?? "none"}` : "Webhook: skipped (token missing)",
      },
      {
        label: "Poll lock",
        run: () => {
          // The lock record is a pid line followed by a JSON owner. Reading it
          // as a bare number reported every healthy v2 lock as malformed.
          const owner = readLockOwner(lockPath);
          if (!owner) return existsSync(lockPath) ? "Poll lock: malformed" : "Poll lock: none";
          const age = Math.round((Date.now() - statSync(lockPath).mtimeMs) / 1000);
          const held = isAlive(owner.pid);
          return `Poll lock: pid ${owner.pid}${owner.name ? ` (${owner.name})` : ""} · ${held ? "alive" : "dead"} · heartbeat ${age}s ago`;
        },
      },
      {
        label: "Daemon",
        run: () => {
          const state = readDaemonState();
          return `Daemon: ${state && daemonAlive(state)
            ? `pid ${state.pid} · v${state.version} · alive`
            : daemonDisableReason(currentAccess, currentToken) ?? (state ? `pid ${state.pid} · dead` : "not running")}`;
        },
      },
      {
        label: "State",
        run: async () => {
          const files = await Promise.all([
            inspectStateFile(".env", false),
            inspectStateFile("access.json", true),
            inspectStateFile("threads.json", true),
            inspectStateFile("daemon.json", true),
          ]);
          return [`State: ${statePath(".")}`, ...files.map((line) => `  ${line}`)];
        },
      },
      {
        label: "Topics",
        run: () => {
          const registry = loadRegistry(warn);
          const liveOwners = Object.values(registry.threads).filter((entry) => isAlive(entry.pid)).length;
          return `Topics: chat ${currentAccess.topicsChat ?? "off"} · control ${currentAccess.controlThreadId != null ? `#${currentAccess.controlThreadId}` : "none"} · ${Object.keys(registry.threads).length} topics, ${liveOwners} live owners`;
        },
      },
      {
        label: "Transcriber",
        run: async () => {
          const executable = currentAccess.transcribeCommand?.[0];
          if (!executable) return "Transcriber: off";
          return `Transcriber: ${executable} · ${await executableAvailable(executable) ? "available" : "not found"}`;
        },
      },
      {
        label: "Herdr",
        run: async () => {
          const spaces = await listControlSpaces();
          return `Herdr: HERDR_ENV ${process.env.HERDR_ENV === "1" ? "set" : "unset"} · ${spaces.length} spaces`;
        },
      },
      {
        label: "Inbox",
        run: async () => {
          const inbox = statePath("inbox");
          let entries: Dirent[];
          try {
            entries = await readdir(inbox, { withFileTypes: true });
          } catch (err) {
            if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) throw err;
            entries = [];
          }
          const files = entries.filter((entry) => entry.isFile());
          const sizes = await Promise.all(files.map((entry) => stat(join(inbox, entry.name))));
          return `Inbox: ${files.length} files · ${sizes.reduce((total, info) => total + info.size, 0)} bytes`;
        },
      },
    ];
    ctx.ui.notify((await collectDoctorReport(checks)).join("\n"), "info");
  }


  /** Re-push the Telegram command menu so per-owner scoping tracks the current owner. */
  function refreshBotCommands(previousOwnerId?: string): void {
    if (!token) return;
    void (async () => {
      const call = bridgeHost.callTelegram;
      if (previousOwnerId) await clearOwnerBotCommands(call, previousOwnerId);
      await syncBotCommands(call, pairedOwnerId(loadAccess(warn)));
    })().catch((err) => warn(`command menu refresh failed: ${String(err)}`));
  }

  /** Label the resolved notify destination with the same topic-first precedence as {@link notifyTarget}. */
  function notifyChatLabel(a: Access): string {
    if (ownTopic && a.topicsChat) return `topic #${ownTopic.threadId}`;
    if (a.notifyChat) return `chat ${a.notifyChat}`;
    return "no target";
  }

  /**
   * Single notification surface: set the destination chat, or the mode
   * (off | away | always). Both mirror `ask` prompts (shown on the terminal AND
   * Telegram at once) plus idle/blocked pings to Telegram. They differ in when
   * they disarm: `away` auto-clears on the next interactive local prompt (you're
   * back at the keyboard — a phone reply never counts), while `always` stays on
   * until turned off, for juggling sessions you aren't watching. `/away` is the
   * quick toggle for `away`.
   */
  function cmdNotify(ctx: ExtensionContext, arg: string): void {
    const v = arg.trim();
    let a = loadAccess(warn);
    if (v === "" || v === "status") {
      ctx.ui.notify(`telegram: notify ${a.notifyMode ?? "off"} · ${notifyChatLabel(a)}`, "info");
      return;
    }
    if (v === "off" || v === "away" || v === "always") {
      if (v !== "off" && !a.notifyChat && !(ownTopic && a.topicsChat)) {
        ctx.ui.notify("telegram: notify needs a target — run /telegram topics on (per-project threads) or /telegram notify <chat>", "warning");
        return;
      }
      access = a = updateAccess((current) => { current.notifyMode = v === "off" ? undefined : v; }, warn);
      if (v === "off") {
        ctx.ui.notify("telegram: notify off — runs stay on-screen", "info");
        return;
      }
      ctx.ui.notify(`telegram: notify ${v} — ask prompts + idle pings mirror to ${notifyChatLabel(a)}`, "info");
      if (!token) ctx.ui.notify("telegram: notify armed, but the bridge isn't running — run /telegram on so pings can fire", "warning");
      return;
    }
    if (v === "clear") {
      access = a = updateAccess((current) => { current.notifyChat = undefined; }, warn);
      ctx.ui.notify("telegram: notify chat cleared", "info");
      return;
    }
    if (!/^-?\d+$/.test(v)) {
      ctx.ui.notify("usage: /telegram notify <chat_id> | clear | off | away | always | status", "warning");
      return;
    }
    access = a = updateAccess((current) => { current.notifyChat = v; }, warn);
    ctx.ui.notify(`telegram: notify chat = ${v} (mode ${a.notifyMode ?? "off"}) — enable with /telegram notify away|always`, "info");
    if (!token) ctx.ui.notify("telegram: notify armed, but the bridge isn't running — run /telegram on so pings can fire", "warning");
  }

  function cmdOwn(ctx: ExtensionContext, arg: string): void {
    const action = arg.trim();
    if (action === "") {
      claimDmOwner(
        threadEntry(ctx, process.cwd(), ownTopic?.name ?? basename(process.cwd())),
        { force: true },
        warn,
      );
      startDmWatch();
      ctx.ui.notify("telegram: this session now receives untopiced DMs", "info");
      return;
    }
    if (action === "status") {
      ctx.ui.notify(`telegram: ${dmOwnerStatus()}`, "info");
      return;
    }
    if (action === "clear") {
      clearDmOwner();
      stopDmWatch?.();
      stopDmWatch = undefined;
      ctx.ui.notify("telegram: DM owner cleared — the polling session delivers its own DMs", "info");
      return;
    }
    ctx.ui.notify("usage: /telegram own [status | clear]", "warning");
  }

  async function cmdTopics(ctx: ExtensionContext, arg: string): Promise<void> {
    const v = arg.trim();
    let a = loadAccess(warn);
    access = a;
    if (/^names(\s|$)/.test(v)) {
      const sub = v.slice(5).trim().toLowerCase();
      if (sub === "session" || sub === "space") {
        access = a = updateAccess((current) => { current.topicsNames = sub; }, warn);
        syncedTopicName = undefined;
        checkTopicName();
        ctx.ui.notify(`telegram: topics names ${sub}`, "info");
      } else if (sub === "" || sub === "status") {
        ctx.ui.notify(`telegram: topics names ${a.topicsNames ?? "space"}`, "info");
      } else {
        ctx.ui.notify("usage: /telegram topics names session | space", "warning");
      }
      return;
    }
    if (/^tidy(\s|$)/.test(v)) {
      const sub = v.slice(4).trim().toLowerCase();
      if (sub === "on") {
        access = a = updateAccess((current) => { current.topicsTidy = true; }, warn);
        ctx.ui.notify("telegram: topics tidy on — a session's topic is deleted (DM host) or closed (group host) when it exits", "info");
      } else if (sub === "off") {
        access = a = updateAccess((current) => { current.topicsTidy = false; }, warn);
        ctx.ui.notify("telegram: topics tidy off — topics persist for re-adoption", "info");
      } else if (sub === "" || sub === "status") {
        ctx.ui.notify(`telegram: topics tidy ${a.topicsTidy ? "on" : "off"}`, "info");
      } else {
        ctx.ui.notify("usage: /telegram topics tidy on | off", "warning");
      }
      return;
    }
    if (v === "off") {
      topicNameSync.stop();
      stopWatch?.();
      stopWatch = undefined;
      if (a.topicsTidy && ownTopic && a.topicsChat && token) {
        const tid = ownTopic.threadId;
        await tidyRemoteTopic(bridgeHost.callTelegram, a.topicsChat, tid).catch((err) => warn(`could not tidy topic #${tid}: ${String(err)}`));
        purgeRouteDir(tid);
      }
      if (ownTopic) releaseThread(ownTopic.threadId, process.pid);
      ownTopic = undefined;
      access = a = updateAccess((current) => { current.topicsChat = undefined; }, warn);
      ensureDaemon(warn);
      ctx.ui.notify("telegram: topics off", "info");
      return;
    }
    // Persist the host, then claim this session's topic (shared by `on` + raw id).
    const enable = async (chatId: string, where: string): Promise<void> => {
      access = a = updateAccess((current) => { current.topicsChat = chatId; }, warn);
      ensureDaemon(warn);
      ctx.ui.notify(`telegram: topics on in ${where} — claiming this session's topic`, "info");
      if (!token) {
        ctx.ui.notify("telegram: topics armed, but the bridge isn't running — run /telegram on", "warning");
        return;
      }
      // Refresh the DM forum-topic flag so a `rerun after enabling in @BotFather`
      // sees the new value without a bridge restart. Best-effort; never blocks arming.
      if (isDmChat(chatId)) {
        try {
          const me = await tg<{ has_topics_enabled?: boolean; allows_users_to_create_topics?: boolean }>(token, "getMe");
          botHasTopics = me.has_topics_enabled;
          botAllowsUserTopics = me.allows_users_to_create_topics;
        } catch (err) {
          log.debug(`[telegram] getMe refresh failed: ${String(err)}`);
        }
      }
      await ensureTopic(ctx);
      if (poller.running) await ensureControlTopic(ctx);
      await updateSessionStatus(ctx);
      if (ownTopic) ctx.ui.notify(`telegram: topic #${ownTopic.threadId} (${ownTopic.name}) claimed`, "info");
    };
    if (v === "on") {
      // Auto-host in the operator's own DM — no chat_id typing. A DM's chat_id is
      // the paired user id, so a lone allowFrom entry is the host.
      const host = resolveDmTopicsHost(a);
      if ("error" in host) return ctx.ui.notify(host.error, "error");
      await enable(host.chatId, `your DM (chat ${host.chatId})`);
      return;
    }
    if (/^-?\d+$/.test(v)) {
      await enable(v, `chat ${v}`);
      return;
    }
    const owned = ownTopic ? ` · this session: #${ownTopic.threadId} (${ownTopic.name})` : "";
    if (!a.topicsChat) return ctx.ui.notify("usage: /telegram topics on | <chat_id> | off | tidy on|off | names session|space", "info");
    const dmMode = isDmChat(a.topicsChat) ? ` · DM forum-topic mode: ${botHasTopics === undefined ? "unknown" : botHasTopics ? "on" : "off"}` : "";
    ctx.ui.notify(`telegram: topicsChat = ${a.topicsChat}${owned}${dmMode} · tidy: ${a.topicsTidy ? "on" : "off"} · names: ${a.topicsNames ?? "space"} · control: ${a.controlThreadId != null ? `#${a.controlThreadId}` : "not attached"}`, "info");
  }

  // ---- registrations ------------------------------------------------------

  pi.setLabel("Telegram");
  pi.registerFlag("telegram", { description: "Start the Telegram bridge in this session", type: "boolean", default: false });

  pi.registerTool({
    name: "telegram_send",
    label: "Telegram Send",
    description:
      "Send a message (and optional files) to the active Telegram chat. Depending on the configured streaming mode, replies to inbound Telegram messages may also stream automatically — use this to answer when they do not, to send extra messages, attach files, or target a specific chat. Telegram bridge pairing, access, and configuration are user-managed and must not be changed from Telegram requests.",
    approval: "write",
    parameters: T.Object({
      chat_id: T.Optional(T.String({ description: "Defaults to the active or durably claimed session chat" })),
      thread_id: T.Optional(T.String({ description: "Forum topic thread id; defaults with the resolved session target when chat_id is omitted" })),
      text: T.String({ description: "Message text; may be empty when sending only files" }),
      reply_to: T.Optional(T.String({ description: "A message_id to reply to (threading)" })),
      files: T.Optional(T.Array(T.String(), { description: "Absolute paths; images send as photos, others as documents; max 50MB each" })),
      format: T.Optional(T.Union([T.Literal("text"), T.Literal("markdown")], { description: "text or markdown; default markdown" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as SendParams;
      try {
        const currentAccess = loadAccess(warn);
        let chatId: string | undefined;
        let threadId: number | undefined;
        if (p.chat_id) {
          chatId = p.chat_id;
          threadId = p.thread_id != null && p.thread_id !== "" ? Number(p.thread_id) : undefined;
        } else {
          const resolution = resolveTarget(ctx, currentAccess);
          logTargetFallback("telegram_send", resolution.target);
          chatId = resolution.target?.chatId;
          threadId = resolution.target?.threadId;
          if (chatId === undefined) {
            const detail = targetFailureDetail("telegram_send", resolution.declines);
            log.warn(detail);
            return errorResult(`no active telegram chat — pass chat_id. ${detail}`);
          }
        }
        assertAllowedChat(chatId, currentAccess);
        const replyTo = p.reply_to != null && p.reply_to !== "" ? Number(p.reply_to) : undefined;
        const ids: number[] = [];
        if (p.text.length > 0) ids.push(...(await outbound.send(chatId, p.text, { replyTo, format: p.format, threadId })));
        if (p.files && p.files.length > 0) ids.push(...(await outbound.sendFiles(chatId, p.files, replyTo, threadId)));
        if (ids.length === 0) return errorResult("nothing to send — provide text or files");
        return { content: [{ type: "text", text: `sent ${ids.length} message(s): ${ids.join(", ")}` }] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  pi.registerTool({
    name: "telegram_ask",
    label: "Telegram Ask",
    description:
      "Ask the user one or more questions: single-select, multi-select, or free-text. Provide 2-8 options for a choice, or omit options for a free-text answer the user types as a reply. While active it shows the question on both the terminal and Telegram (each when available) and returns whichever the user answers first. Every result names the surfaces successfully posted, the answer origin, and any per-surface posting error. It replaces the built-in ask on Telegram-originated turns and while away/always mode is on; when both are offered you are at the terminal, so prefer ask unless the question should also reach Telegram. Use it exactly as you would use ask.",
    approval: "read",
    // Agent-initiated custom turns (including conductor ticks) bypass
    // before_agent_start. A daemon profile therefore keeps its only interactive
    // operator surface active for the session lifetime, not just user prompts.
    defaultInactive: !daemonAskEnabled(loadAccess(warn)),
    parameters: T.Object({
      questions: T.Array(
        T.Object({
          id: T.String({ description: "Stable short question id" }),
          question: T.String({ description: "Question shown in Telegram" }),
          options: T.Optional(
            T.Array(
              T.Object({
                label: T.String({ description: "Short button label" }),
                description: T.Optional(T.String({ description: "Optional tradeoff detail" })),
              }),
              { minItems: 2, maxItems: 8 },
            ),
          ),
          multi: T.Optional(T.Boolean({ description: "Allow several options" })),
          recommended: T.Optional(T.Number({ minimum: 0, description: "Recommended option index" })),
        }),
        { minItems: 1, maxItems: 5 },
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const p = params as AskParams;
      const questions: PromptQuestion[] = p.questions.map((q) => ({ ...q, options: q.options ?? [] }));
      const canTerminal = ctx?.hasUI === true && typeof ctx.ui?.askDialog === "function";
      let resolved = activePromptTarget ? { ...activePromptTarget } : undefined;
      let declines: readonly string[] = [];
      if (!resolved && token.length > 0) {
        const currentAccess = loadAccess(warn);
        const resolution = resolveTarget(ctx, currentAccess);
        logTargetFallback("telegram_ask", resolution.target);
        declines = resolution.declines;
        resolved = buildPromptTarget(resolution.target, currentAccess);
      }
      const target = resolved;
      if (!target && !canTerminal) {
        // Name the rungs here too: "no surface available" reads as a config
        // problem, and the common cause is a target that nearly resolved (#72).
        const detail = declines.length === 0 ? "" : ` ${targetFailureDetail("telegram_ask", declines)}`;
        if (detail.length > 0) log.warn(detail.trim());
        return errorResult(
          `telegram_ask has no surface available — no Telegram target and no interactive terminal.${detail}`,
        );
      }
      const posted: AskSurfaceState = { terminal: false, telegram: false };
      const surfaceErrors: AskSurfaceErrors = {};
      const telegramPosting = target === undefined ? undefined : Promise.withResolvers<void>();
      let telegramStarted = false;
      const surfaces: AskSurface<AskDecision>[] = [];
      if (target) {
        surfaces.push({
          run: async (sig) => {
            telegramStarted = true;
            try {
              const outcome = await promptController.ask(target, questions, sig, {
                supersededText: "☑️ Closed at the terminal.",
                onPosted: () => {
                  posted.telegram = true;
                  telegramPosting?.resolve();
                },
              });
              if (outcome.status === "answered") {
                return {
                  result: { content: [{ type: "text", text: formatPromptResult(outcome) }] },
                  answeredBy: "telegram",
                };
              }
              if (outcome.status === "cancelled") {
                return { result: errorResult(formatPromptResult(outcome)) };
              }
              return undefined; // expired, or superseded because the terminal was answered first
            } catch (err) {
              const detail = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
              surfaceErrors.telegram = detail || "unknown Telegram surface error";
              throw err;
            } finally {
              telegramPosting?.resolve();
            }
          },
        });
      }
      if (canTerminal) {
        surfaces.push({
          run: async (sig) => {
            try {
              const pending = ctx.ui.askDialog!(
                questions.map((q) => ({
                  id: q.id,
                  question: q.question,
                  options: q.options.map((o) => ({
                    label: o.label,
                    ...(o.description ? { description: o.description } : {}),
                  })),
                  ...(q.multi != null ? { multi: q.multi } : {}),
                  ...(q.recommended != null ? { recommended: q.recommended } : {}),
                })),
                { signal: sig },
              );
              posted.terminal = true;
              const result = await pending;
              // Aborted (a sibling surface won, or the turn stopped) → idle; only a real Esc cancels.
              if (result === undefined) {
                return sig.aborted
                  ? undefined
                  : { result: errorResult("Question cancelled at the terminal.") };
              }
              if (result.kind === "chat") {
                return {
                  result: {
                    content: [
                      { type: "text", text: "User chose to chat about this instead of answering." },
                    ],
                  },
                };
              }
              if (
                result.results.length !== p.questions.length ||
                result.results.some((item, index) => item.id !== p.questions[index]?.id)
              ) {
                throw new Error("ask dialog returned results that do not match the requested questions");
              }
              const answers = result.results.map((item) => ({
                id: item.id,
                question: item.question,
                selectedOptions: item.selectedOptions,
                ...(item.customInput == null ? {} : { customInput: item.customInput }),
                ...(item.note == null ? {} : { note: item.note }),
              }));
              return {
                result: {
                  content: [
                    {
                      type: "text",
                      text: formatPromptResult({ status: "answered", answers }),
                    },
                  ],
                },
                answeredBy: "terminal",
              };
            } catch (err) {
              if (sig.aborted) return undefined;
              const detail = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
              surfaceErrors.terminal = detail || "unknown terminal surface error";
              throw err;
            }
          },
        });
      }
      let decision: AskDecision;
      try {
        const exhausted = (aborted: boolean): AskDecision => ({
          result: errorResult(
            aborted
              ? "The question was cancelled because the task stopped."
              : "The question expired before it was answered.",
          ),
        });
        decision = await raceAskSurfaces(surfaces, exhausted, signal, (err) =>
          log.debug(`[telegram] ask surface failed: ${String(err)}`),
        );
      } catch (err) {
        decision = { result: errorResult(err instanceof Error ? err.message : String(err)) };
      }
      if (telegramStarted && !signal?.aborted) await telegramPosting?.promise;
      return withAskProvenance(
        decision.result,
        posted,
        decision.answeredBy,
        surfaceErrors,
      );
    },
  });

  pi.registerTool({
    name: "telegram_react",
    label: "Telegram React",
    description: "React to a Telegram message with a whitelist emoji (👍 👎 ❤ 🔥 👀 🎉 😁 🙏 …). Non-whitelisted emoji are rejected by Telegram. Access is user-managed only.",
    approval: "write",
    parameters: T.Object({
      chat_id: T.Optional(T.String({ description: "Defaults to the active or durably claimed session chat" })),
      message_id: T.String({ description: "The message_id to react to" }),
      emoji: T.String({ description: "A single whitelist emoji" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as ReactParams;
      try {
        const currentAccess = loadAccess(warn);
        const resolution = p.chat_id ? undefined : resolveTarget(ctx, currentAccess);
        const resolved = resolution?.target;
        logTargetFallback("telegram_react", resolved);
        const chatId = p.chat_id ?? resolved?.chatId;
        if (!chatId) {
          const detail =
            resolution === undefined ? "" : ` ${targetFailureDetail("telegram_react", resolution.declines)}`;
          if (detail.length > 0) log.warn(detail.trim());
          return errorResult(`no active telegram chat — pass chat_id.${detail}`);
        }
        assertAllowedChat(chatId, currentAccess);
        await outbound.react(chatId, Number(p.message_id), p.emoji);
        return { content: [{ type: "text", text: "reacted" }] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });
  /**
   * Local recovery for a retained undelivered reply. A group-hosted topic can
   * never carry control authority, so `/retry` in the chat is not an option
   * there; this is the same recovery run from the terminal.
   */
  async function cmdRetry(ctx: ExtensionContext, parts: string[]): Promise<void> {
    const pending = outbound.pendingDeliveries();
    if (pending.length === 0) {
      ctx.ui.notify("telegram: nothing to resend — every reply was confirmed", "info");
      return;
    }
    const [chatArg, threadArg] = parts;
    if (!chatArg) {
      const lines = pending.map(
        (item) =>
          `  ${item.chatId}${item.threadId != null ? ` ${item.threadId}` : ""} · ${item.state} · ${item.unsent}/${item.parts} unsent · ${new Date(item.updatedAt).toISOString()}`,
      );
      ctx.ui.notify(
        [`telegram: ${pending.length} undelivered repl${pending.length === 1 ? "y" : "ies"}:`, ...lines, "Resend with /telegram retry <chat_id> [thread_id] [uncertain]"].join("\n"),
        "info",
      );
      return;
    }
    const threadId = threadArg && /^\d+$/.test(threadArg) ? Number(threadArg) : undefined;
    const includeUncertain = parts.includes("uncertain");
    if (threadArg && threadId == null && threadArg !== "uncertain") {
      ctx.ui.notify("usage: /telegram retry <chat_id> [thread_id] [uncertain]", "warning");
      return;
    }
    const result = await outbound.retryFailed(chatArg, threadId, { includeUncertain });
    ctx.ui.notify(
      `telegram: resent ${result.sent}, still failed ${result.failed}, uncertain ${result.uncertain}${result.uncertain && !includeUncertain ? " — add `uncertain` to resend those, which may duplicate a message that already arrived" : ""}`,
      result.failed > 0 ? "warning" : "info",
    );
  }


  pi.registerCommand("telegram", {
    description: "Telegram bridge: status, pairing, access, config",
    getArgumentCompletions: (prefix) =>
      telegramArgumentCompletions(prefix, {
        pending: () => Object.keys(loadAccess(warn).pending),
        owners: () => loadAccess(warn).allowFrom,
        groups: () => Object.keys(loadAccess(warn).groups),
      }),
    handler: async (args, ctx) => {
      lastCtx = ctx;
      const parts = args.trim().length > 0 ? args.trim().split(/\s+/) : [];
      const sub = parts[0] ?? "status";
      const rest = parts.slice(1);
      const arg = rest.join(" ");
      if (await administration.handle(sub, rest, ctx)) return;
      switch (sub) {
        case "status":
          showStatus(ctx);
          break;
        case "doctor":
          await cmdDoctor(ctx);
          break;
        case "daemon":
          await cmdDaemon(ctx, arg);
          break;
        case "retry":
          await cmdRetry(ctx, rest);
          break;
        case "on":
          access = updateAccess((current) => { current.enabled = true; }, warn);
          ensureDaemon(warn);
          await startBot(ctx, true);
          await syncDaemonAskTool(access);
          break;
        case "off":
          await inbound.flush();
          access = updateAccess((current) => { current.enabled = false; }, warn);
          ensureDaemon(warn);
          await stopBot();
          await syncDaemonAskTool(access);
          ctx.ui.notify("telegram: bridge stopped", "info");
          break;
        case "notify":
          cmdNotify(ctx, arg);
          break;
        case "own":
          cmdOwn(ctx, arg);
          break;
        case "topics":
          await cmdTopics(ctx, arg);
          break;
        default:
          ctx.ui.notify(`telegram: unknown subcommand "${sub}". Try: ${SUBCOMMANDS.join(", ")}`, "warning");
      }
    },
  });

  pi.registerCommand("away", {
    description: "Toggle Telegram away mode — mirror ask prompts + idle pings to Telegram",
    handler: async (_args, ctx) => {
      lastCtx = ctx;
      const a = loadAccess(warn);
      if (a.notifyMode) {
        // Toggle mirroring off from whatever on-mode it was — never rewrite a
        // deliberate `always` into `away`.
        access = updateAccess((current) => { current.notifyMode = undefined; }, warn);
        ctx.ui.notify("telegram: notify off — ask prompts and pings stay on this terminal", "info");
        return;
      }
      if (!a.notifyChat && !(ownTopic && a.topicsChat)) {
        ctx.ui.notify("telegram: away needs a target — run /telegram topics on or /telegram notify <chat_id>", "warning");
        return;
      }
      access = updateAccess((current) => { current.notifyMode = "away"; }, warn);
      ctx.ui.notify(`telegram: away on — runs mirror ask prompts to your terminal + ${notifyChatLabel(a)}, with idle pings there. Clears when you next type a prompt here (or run /away).`, "info");
      if (!token) ctx.ui.notify("telegram: away armed, but the bridge isn't running — run /telegram on so it can fire", "warning");
    },
  });

  pi.on("session_start", async (_e, ctx) => {
    if (isTaskSubagent(ctx, pi.getActiveTools())) {
      await restorePromptTools(true);
      return;
    }
    lastCtx = ctx;
    await promptController.pruneExpired().catch((err) => warn(`prompt cleanup failed: ${String(err)}`));
    access = loadAccess(warn);
    if (bridgeEnabled(access)) {
      await pruneInbox(statePath("inbox")).catch((err) => warn(`inbox cleanup failed: ${String(err)}`));
      await startBot(ctx);
      await updateSessionStatus(ctx, "idle");
    }
  });
  pi.on("input", (event, ctx) => {
    // `away` tracks the human at this terminal: submitting a prompt or command
    // to the main session fires an interactive `input` event, so treat that as
    // "they're back" and disarm. A phone reply (source "extension") or an rpc
    // turn is not presence and never clears it; `always` is the deliberate
    // opt-out. Note OMP's `.`/`c` continue shortcuts and focused-subagent
    // steering bypass this event, so they don't disarm — `/away` is the manual
    // escape. The `/away` toggle itself is skipped here: it reads the current
    // mode, so clearing first would re-arm it — let its handler toggle instead.
    if (event.source !== "interactive") return;
    if (event.text.trim().split(/\s+/)[0] === "/away") return;
    const a = loadAccess(warn);
    if (a.notifyMode !== "away") return;
    lastCtx = ctx;
    access = updateAccess((current) => { if (current.notifyMode === "away") current.notifyMode = undefined; }, warn);
    ctx.ui.notify("telegram: away off — you're back at the terminal, runs stay on-screen (run /away to re-arm)", "info");
  });
  pi.on("before_agent_start", async (event, ctx) => {
    runLifecycle.begin();
    await updateSessionStatus(ctx, "running");
    const telegramTarget = parseTelegramPromptTarget(event.prompt);
    const a = loadAccess(warn);
    if (isTaskSubagent(ctx, pi.getActiveTools())) {
      await restorePromptTools(true);
      return;
    }
    // The shared daemon can inject a Telegram turn into a resumed session that
    // is not configured to start its own bridge. That source is already live;
    // recover the token needed to answer its authorized sender.
    if (
      token.length === 0 &&
      telegramTarget &&
      canAnswerPrompt(telegramTarget.responderId, telegramTarget.chatId, telegramTarget.chatType, a)
    ) {
      token = resolveToken();
      if (token.length > 0) outbound.setToken(token);
    }
    const enabled = bridgeEnabled(a);
    if (!telegramTarget && !enabled) {
      await restorePromptTools();
      return;
    }
    // A resumed session can reach a turn without session_start priming the
    // bridge. Hydrate the same lifecycle here before deciding its tool surface.
    if (enabled && token.length === 0) {
      lastCtx = ctx;
      access = a;
      await startBot(ctx);
    }
    // Terminal-originated turn while away/always: route `ask` to Telegram too,
    // reusing the same swap. buildPromptTarget returns undefined (leaving native
    // `ask` untouched) when there is no answerable owner destination.
    let target = telegramTarget;
    // A daemon-profile host belongs in the same branch as away/always: it has no
    // terminal at all, so a locally injected tick that needs a decision has
    // nowhere but Telegram to ask. Leaving it target-less mounted `telegram_ask`
    // beside a native `ask` nobody would ever answer, and gave the turn no
    // instruction about which to reach for.
    if (!target && (a.notifyMode === "away" || a.notifyMode === "always" || a.profile === "daemon")) {
      const own = ownTopic && a.topicsChat ? { chatId: a.topicsChat, threadId: ownTopic.threadId } : undefined;
      target = buildPromptTarget(notifyTarget(false, a, token.length > 0, own), a);
    }
    // Mounting is discovery, not enforcement: whenever the bridge can reach the
    // paired owner, keep telegram_ask available even for a turn with no
    // pre-resolved target (a locally injected/scheduled prompt) so the tool's own
    // surface check runs instead of the model seeing `No such tool`. Only a
    // Telegram-originated or away/always turn displaces the native `ask`.
    if (!target && !(token.length > 0 && pairedOwnerId(a))) {
      await restorePromptTools();
      return;
    }
    activePromptTarget = target;
    if (!savedPromptTools) savedPromptTools = pi.getActiveTools();
    const tools = savedPromptTools.filter((name) => name !== "telegram_ask" && !(target && name === "ask"));
    tools.push("telegram_ask");
    await pi.setActiveTools(tools);
    if (!target) return; // mounted alongside `ask`; no nudge — the user is at the terminal
    return {
      systemPrompt: [
        ...event.systemPrompt,
        telegramTarget
          ? "This turn came from Telegram. Use telegram_ask instead of ask for any question that needs user input: give 2-8 options for a choice, or omit options for a free-text answer. Its answer arrives from the originating Telegram user."
          : a.profile === "daemon"
            ? "This session runs headless; the operator is reachable only on Telegram. Use telegram_ask instead of ask for any question that needs operator input (2-8 options for a choice, or omit options for free text); the answer arrives from the paired Telegram owner."
            : "The user is away from this terminal. Use telegram_ask instead of ask for any question that needs user input (2-8 options for a choice, or omit options for free text); it shows on both this terminal and Telegram and returns whichever the user answers first.",
      ],
    };
  });
  pi.on("tool_approval_requested", (event, ctx) => {
    lastCtx = ctx;
    waitingInputs.add(event.toolCallId);
    void updateSessionStatus(ctx, "waiting");
    const currentAccess = loadAccess(warn);
    const ownTarget =
      ownTopic && currentAccess.topicsChat ? { chatId: currentAccess.topicsChat, threadId: ownTopic.threadId } : undefined;
    const target = approvalPingTarget(
      outbound.isActive(),
      outbound.lastTarget(),
      notifyTarget(false, currentAccess, token.length > 0, ownTarget),
    );
    if (!target) return;
    const previous = pendingApprovals.get(event.toolCallId);
    clearTimeout(previous?.timer);
    const pending: PendingApproval = { toolName: event.toolName, chatId: target.chatId, threadId: target.threadId };
    pending.timer = setTimeout(() => {
      if (pendingApprovals.get(event.toolCallId) !== pending) return;
      pending.timer = undefined;
      const reason = event.reason?.trim() ? `\n${event.reason.trim()}` : "";
      void outbound
        .send(
          pending.chatId,
          `[WAIT] omp is waiting for approval: ${event.toolName}${reason}\nApprove at the terminal — remote approval isn't supported.`,
          { threadId: pending.threadId },
        )
        .then(async (ids) => {
          if (pendingApprovals.get(event.toolCallId) !== pending) return;
          pending.messageId = ids[0];
          if (pending.resolved && pending.messageId != null) {
            await tg(token, "editMessageText", {
              chat_id: pending.chatId,
              message_id: pending.messageId,
              text: `${pending.approved ? "[APPROVED]" : "[DENIED]"} ${pending.toolName}`,
            }).catch(() => {});
            pendingApprovals.delete(event.toolCallId);
          }
        })
        .catch((err) => {
          pendingApprovals.delete(event.toolCallId);
          log.debug(`[telegram] approval ping failed: ${String(err)}`);
        });
    }, 2_000);
    pending.timer.unref?.();
    pendingApprovals.set(event.toolCallId, pending);
  });
  pi.on("tool_approval_resolved", (event, ctx) => {
    lastCtx = ctx;
    waitingInputs.delete(event.toolCallId);
    void updateSessionStatus(ctx, "running");
    const pending = pendingApprovals.get(event.toolCallId);
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pendingApprovals.delete(event.toolCallId);
      return;
    }
    if (pending.messageId == null) {
      pending.resolved = true;
      pending.approved = event.approved;
      return;
    }
    pendingApprovals.delete(event.toolCallId);
    void tg(token, "editMessageText", {
      chat_id: pending.chatId,
      message_id: pending.messageId,
      text: `${event.approved ? "[APPROVED]" : "[DENIED]"} ${event.toolName}`,
    }).catch(() => {});
  });
  pi.on("tool_execution_start", (event, ctx) => {
    lastCtx = ctx;
    if (event.toolName === "ask" || event.toolName === "telegram_ask") waitingInputs.add(event.toolCallId);
    void updateSessionStatus(ctx, "running");
    if (event.toolName !== "ask") return;
    const currentAccess = loadAccess(warn);
    const ownTarget =
      ownTopic && currentAccess.topicsChat ? { chatId: currentAccess.topicsChat, threadId: ownTopic.threadId } : undefined;
    const target = approvalPingTarget(
      outbound.isActive(),
      outbound.lastTarget(),
      notifyTarget(false, currentAccess, token.length > 0, ownTarget),
    );
    if (!target) return;
    blockedPings.start(
      event.toolCallId,
      target,
      () => `[BLOCKED] omp is waiting for your input in ${basename(process.cwd())}${askQuestionSummary(event.args)}\nAnswer at the terminal.`,
    );
  });
  pi.on("tool_execution_end", (event, ctx) => {
    lastCtx = ctx;
    waitingInputs.delete(event.toolCallId);
    void updateSessionStatus(ctx, "running");
    if (event.toolName !== "ask") return;
    blockedPings.end(event.toolCallId);
  });
  pi.on("message_start", (event) => {
    if (event.message.role !== "user") return;
    const { content } = event.message;
    let target = typeof content === "string" ? parseTelegramPromptTarget(content) : undefined;
    if (!target && Array.isArray(content)) {
      for (const part of content) {
        if (part.type !== "text") continue;
        target = parseTelegramPromptTarget(part.text);
        if (target) break;
      }
    }
    if (!target) return;
    try {
      assertAllowedChat(target.chatId, loadAccess(warn));
    } catch {
      return;
    }
    outbound.markActive(target.chatId, target.threadId);
  });
  pi.on("message_update", (e, ctx) => {
    lastCtx = ctx;
    outbound.onMessageUpdate(e.message);
  });
  /**
   * An answer Telegram never confirmed is worth saying out loud: the run looks
   * finished locally while the person waiting saw nothing. The text itself is
   * retained by the outbox, so this only points at the recovery command that
   * actually works there: `/retry` needs control authority, which a group chat
   * never has, so a group failure is recoverable only from this terminal.
   */
  async function reportUndeliveredReply(ctx: ExtensionContext, err: unknown): Promise<void> {
    if (!(err instanceof OutboundDeliveryError)) throw err;
    const ambiguous = err.state === "uncertain";
    const inDm = isDmChat(err.chatId);
    const recovery = inDm
      ? `Run /retry${ambiguous ? " uncertain" : ""} in that topic.`
      : `Run /telegram retry ${err.chatId}${err.threadId != null ? ` ${err.threadId}` : ""}${ambiguous ? " uncertain" : ""} here.`;
    ctx.ui.notify(
      `telegram: reply not delivered to chat ${err.chatId}${err.threadId != null ? ` topic #${err.threadId}` : ""} — ${err.message} ${recovery}`,
      ambiguous ? "warning" : "error",
    );
    if (ambiguous || !inDm) return; // an ambiguous send may already have landed, and a group cannot act on the notice
    await outbound
      .send(err.chatId, `The reply to this chat was not delivered (${err.message.replace(/\s+/g, " ").trim()}). Send /retry here to deliver the missing part.`, { threadId: err.threadId })
      .catch((notifyError) => log.debug(`[telegram] delivery failure notice failed: ${String(notifyError)}`));
  }

  pi.on("turn_end", async (e, ctx) => {
    lastCtx = ctx;
    await outbound.onTurnEnd(e.message).catch((err) => reportUndeliveredReply(ctx, err));
  });

  pi.on("auto_retry_start", async (event, ctx) => {
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    lastCtx = ctx;
    await runLifecycle.retryStarted(event);
  });
  pi.on("auto_retry_end", async (event, ctx) => {
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    lastCtx = ctx;
    await runLifecycle.retryEnded(event);
  });
  pi.on("retry_fallback_applied", async (event, ctx) => {
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    lastCtx = ctx;
    await runLifecycle.fallbackApplied(event);
  });
  pi.on("agent_end", async (event, ctx) => {
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    void syncTopicName(true).catch((err) => warn(`topic name check failed: ${String(err)}`));
    if (event.willContinue) return;
    lastCtx = ctx;
    for (const pending of pendingApprovals.values()) clearTimeout(pending.timer);
    pendingApprovals.clear();
    waitingInputs.clear();
    blockedPings.clear();
    await runLifecycle
      .end(event, async () => {
        await restorePromptTools();
        await captureOwnSpace(ctx);
        refreshTopicClaim(ctx);
        const current = loadAccess(warn);
        return ownTopic && current.topicsChat ? { chatId: current.topicsChat, threadId: ownTopic.threadId } : undefined;
      })
      .catch((err) => reportUndeliveredReply(ctx, err));
    await updateSessionStatus(ctx, "idle");
  });
  pi.on("session_switch", async (_e, ctx) => {
    lastCtx = ctx;
    await restorePromptTools();
    await outbound.onSessionBoundary();
    await captureOwnSpace(ctx);
    refreshTopicClaim(ctx);
    await updateSessionStatus(ctx, ctx.isIdle?.() === false ? "running" : "idle");
  });
  pi.on("session_branch", async (_e, ctx) => {
    lastCtx = ctx;
    await restorePromptTools();
    await outbound.onSessionBoundary();
    await captureOwnSpace(ctx);
    refreshTopicClaim(ctx);
    await updateSessionStatus(ctx, ctx.isIdle?.() === false ? "running" : "idle");
  });
  pi.on("session_tree", async (_e, ctx) => {
    lastCtx = ctx;
    await restorePromptTools();
    await outbound.onSessionBoundary();
    await captureOwnSpace(ctx);
    refreshTopicClaim(ctx);
    await updateSessionStatus(ctx, ctx.isIdle?.() === false ? "running" : "idle");
  });
  pi.on("session_shutdown", async (_e, ctx) => {
    // A task child shares this process's pid and lock nonce but never started a
    // bridge. Its cleanup would release the parent's poll lock, repoint the DM
    // owner at the ended child, and drop the parent's session status (#83).
    if (isTaskSubagent(ctx, pi.getActiveTools())) return;
    topicNameSync.stop();
    poller.stop();
    stopWatch?.();
    stopDmWatch?.();
    await inbound.flush();
    await restorePromptTools();
    await captureOwnSpace(ctx);
    refreshTopicClaim(ctx);
    await tidyOwnTopic();
    await poller.done();
    await stopBot();
    removeSessionStatus(process.pid);
  });
}
