import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAccess, loadAccess, saveAccess, statePath } from "./access";
import { type Logger, type TgMessage, TgError } from "./api";
import { type BridgeHost, BOT_COMMANDS, PUBLIC_BOT_COMMANDS, cleanupPreviewLine, handleUpdate, parseCleanupArgs, selectCleanupTargets, syncBotCommands } from "./bridge";
import { type TelegramCall, SpawnController } from "./control";
import { TelegramPromptController } from "./prompts";
import { sessionCardCallbackId } from "./session-status";
import { DM_ROUTE_KEY, type ThreadEntry, claimDmOwner, classifyStale, loadRegistry, saveRegistry, watchRoute } from "./topics";
import { handleSessionRename } from "./session-rename";

const previousStateDir = process.env.OMP_TELEGRAM_STATE_DIR;
let dir: string;
let calls: Array<{ method: string; payload: Record<string, unknown> }>;

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omp-tg-bridge-"));
  process.env.OMP_TELEGRAM_STATE_DIR = dir;
  calls = [];
  saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 });
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.OMP_TELEGRAM_STATE_DIR;
  else process.env.OMP_TELEGRAM_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

function makeHost(overrides: Partial<BridgeHost> = {}): BridgeHost {
  const callTelegram: TelegramCall = async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
    calls.push({ method, payload });
    return undefined!;
  };
  return {
    isDaemon: true,
    selfPid: process.pid + 1000,
    token: () => "token",
    botUsername: () => "omp_bot",
    botHasTopics: () => true,
    botAllowsUserTopics: () => false,
    ownThreadId: () => undefined,
    callTelegram,
    warn: () => {},
    log,
    spawnController: new SpawnController({ getAccess: () => defaultAccess(), callTelegram, warn: () => {} }),
    promptController: new TelegramPromptController({ callTelegram, authorize: () => false }),
    ...overrides,
  };
}

function message(text: string, topic?: number): TgMessage {
  return {
    message_id: topic ?? 1,
    date: 1,
    from: { id: 42 },
    chat: { id: 42, type: "private" },
    text,
    ...(topic == null ? {} : { is_topic_message: true, message_thread_id: topic }),
  };
}

type InlineButton = { text: string; callback_data: string };
/** Read the inline keyboard the bridge attached to a captured sendMessage payload. */
function keyboardOf(call: { payload: Record<string, unknown> } | undefined): InlineButton[][] {
  const markup = call?.payload.reply_markup;
  if (!markup || typeof markup !== "object" || !("inline_keyboard" in markup)) throw new Error("payload has no inline keyboard");
  const rows = markup.inline_keyboard; // unknown after the `in` narrow
  return rows as InlineButton[][]; // known Bot API shape in these tests
}

describe("/rename", () => {
  let name: string | undefined;
  let renamed: string[];
  let syncChecks: number;

  beforeEach(() => {
    name = "Current session";
    renamed = [];
    syncChecks = 0;
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/project", name: "project", claimedAt: 1 } },
    });
  });

  function renameHost(): BridgeHost {
    return makeHost({
      isDaemon: false,
      selfPid: process.pid,
      ownThreadId: () => 7,
      handleSessionCommand: async (msg, parsed) => {
        if (parsed.name !== "rename") return false;
        await handleSessionRename(msg, parsed.args, {
          access: loadAccess(),
          ownThreadId: 7,
          hasContext: true,
          getSessionName: () => name,
          setSessionName: (value) => { name = value; renamed.push(value); },
          syncTopicName: () => { syncChecks++; },
          reply: async (text) => { calls.push({ method: "sendMessage", payload: { text } }); },
        });
        return true;
      },
    });
  }

  test("the paired owner renames its session, preserving the full normalized name", async () => {
    saveAccess({ ...loadAccess(), topicsNames: "session" });
    const fullName = "a".repeat(40) + " new name";
    await handleUpdate(renameHost(), { update_id: 1, message: message(`/rename  ${fullName.replace(/ /g, "  ")}  `, 7) });
    expect(renamed).toEqual([fullName]);
    expect(syncChecks).toBe(1);
    expect(calls.at(-1)?.payload.text).toBe(`Session renamed: ${fullName}`);
  });

  test("bare /rename shows the current name and usage without mutation", async () => {
    await handleUpdate(renameHost(), { update_id: 2, message: message("/rename", 7) });
    expect(calls.at(-1)?.payload.text).toBe("Current session name: Current session\nUsage: /rename <name>");
    expect(renamed).toEqual([]);
    expect(syncChecks).toBe(0);
  });

  test("a non-owner cannot rename or obtain the session name", async () => {
    await handleUpdate(renameHost(), { update_id: 3, message: { ...message("/rename hacked", 7), from: { id: 99 } } });
    expect(renamed).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("the control topic and untopiced DM show usage only", async () => {
    for (const topic of [99, undefined]) {
      await handleUpdate(renameHost(), { update_id: 4, message: message("/rename wrong", topic) });
      expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
    }
    expect(renamed).toEqual([]);
    expect(syncChecks).toBe(0);
  });

  test("an unowned topic shows usage only", async () => {
    await handleUpdate(renameHost(), { update_id: 5, message: message("/rename wrong", 8) });
    expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
    expect(renamed).toEqual([]);
  });

  test("a resumable dead topic shows usage instead of starting the session", async () => {
    const registry = loadRegistry();
    registry.threads["8"] = {
      pid: 2_000_000_000,
      cwd: "/tmp/project",
      name: "project",
      claimedAt: 1,
      sessionFile: "/tmp/session.jsonl",
      workspaceId: "workspace-1",
      workspaceLabel: "project",
      workspaceTerminalIds: ["pane-1"],
    };
    saveRegistry(registry);
    const resumed: number[] = [];
    await handleUpdate(makeHost({ resumeTopic: async (_msg, threadId) => void resumed.push(threadId) }), {
      update_id: 10,
      message: message("/rename wrong", 8),
    });
    expect(resumed).toEqual([]);
    expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
  });

  test("accepts the @botname suffix", async () => {
    await handleUpdate(renameHost(), { update_id: 6, message: message("/rename@omp_bot New name", 7) });
    expect(renamed).toEqual(["New name"]);
  });

  test("space mode still renames the session and explains how to follow session names", async () => {
    saveAccess({ ...loadAccess(), topicsNames: "space" });
    await handleUpdate(renameHost(), { update_id: 8, message: message("/rename New name", 7) });
    expect(renamed).toEqual(["New name"]);
    expect(calls.at(-1)?.payload.text).toBe("Session renamed: New name\nTopic keeps the space name. Use /telegram topics names session to follow session names.");
    expect(loadRegistry().threads["7"].name).toBe("project");
  });

  test("a daemon forwards /rename unchanged to the live owning session", async () => {
    const msg = message("/rename@omp_bot New name", 7);
    await handleUpdate(makeHost(), { update_id: 9, message: msg });
    const delivered = Promise.withResolvers<TgMessage>();
    const stop = watchRoute(7, (routed) => { delivered.resolve(routed); }, log);
    try {
      expect((await delivered.promise).text).toBe(msg.text);
      expect(calls).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("shared bridge routing", () => {
  test("forwards a live foreign topic through the filesystem spool", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });

    await handleUpdate(makeHost(), { update_id: 1, message: message("hello", 7) });

    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);
    expect(calls).toEqual([]);
  });
  test("fails closed when a foreign route cannot be spooled", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });
    writeFileSync(statePath("route"), "not a directory");
    const delivered: TgMessage[] = [];

    await handleUpdate(makeHost({ deliverLocal: async (msg) => void delivered.push(msg) }), {
      update_id: 101,
      message: message("must not fall back", 7),
    });

    expect(delivered).toEqual([]);
    expect(calls.some((call) => String(call.payload.text).includes("It was not delivered"))).toBe(true);
  });


  test("queues and starts resume for an unowned owner topic", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "8": {
          pid: 2_000_000_000,
          cwd: "/tmp/project",
          name: "project",
          claimedAt: 1,
          sessionFile: "/tmp/session.jsonl",
          workspaceId: "workspace-1",
          workspaceLabel: "project",
          workspaceTerminalIds: ["pane-1"],
        },
      },
    });
    const resumed: number[] = [];

    await handleUpdate(makeHost({ resumeTopic: async (_msg, threadId) => void resumed.push(threadId) }), {
      update_id: 2,
      message: message("continue", 8),
    });

    expect(resumed).toEqual([8]);
    expect(readdirSync(statePath("route", "8"))).toHaveLength(1);
  });

  test("redirects deliverable untopiced messages in daemon mode", async () => {
    await handleUpdate(makeHost(), { update_id: 3, message: message("hello") });

    expect(calls.at(-1)?.method).toBe("sendMessage");
    expect(calls.at(-1)?.payload.text).toContain("routes conversations through session topics");
  });

  test("routes an untopiced DM through the pinned owner instead of the polling session", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];
    const incoming = message("yeah go ahead");

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid + 1,
        sessionIdentity: () => ({ sessionFile: "/tmp/other.jsonl" }),
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 30, message: incoming },
    );

    expect(delivered).toHaveLength(0);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
    const received: TgMessage[] = [];
    const stop = watchRoute(DM_ROUTE_KEY, (msg) => received.push(msg));
    stop();
    expect(received.map((msg) => msg.text)).toEqual([incoming.text]);
  });

  test("refuses a DM when its pinned owner is not running", async () => {
    claimDmOwner({
      pid: 2_000_000_000,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        alive: () => false,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 31, message: message("continue") },
    );

    expect(delivered).toHaveLength(0);
    expect(existsSync(statePath("route", DM_ROUTE_KEY))).toBe(false);
    expect(calls.at(-1)?.payload.text).toBe(
      'Direct messages are pinned to omp session "fleet" (/tmp/fleet.jsonl), which is not running. Resume it, or run /telegram own in the session that should receive DMs.',
    );
  });

  test("keeps single-session delivery when no DM owner is recorded", async () => {
    const delivered: TgMessage[] = [];
    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 32, message: message("hello") },
    );

    expect(delivered.map((msg) => msg.text)).toEqual(["hello"]);
  });

  test("recognizes a resumed DM owner by session file and still uses its durable route", async () => {
    claimDmOwner({
      pid: 2_000_000_000,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        sessionIdentity: () => ({ sessionFile: "/tmp/fleet.jsonl" }),
        alive: () => false,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 33, message: message("resumed") },
    );

    expect(delivered).toEqual([]);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
  });


  test("spools session commands to a live foreign DM owner", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const sessionCommands: string[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid + 1,
        sessionIdentity: () => ({ sessionFile: "/tmp/other.jsonl" }),
        handleSessionCommand: async (_msg, parsed) => {
          sessionCommands.push(parsed.name);
          return true;
        },
      }),
      { update_id: 34, message: message("/stop") },
    );

    expect(sessionCommands).toEqual([]);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
  });

  test("the daemon forwards untopiced DMs to a live owner", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });

    await handleUpdate(makeHost(), { update_id: 35, message: message("hello") });

    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test("handles global commands in the daemon", async () => {
    await handleUpdate(makeHost(), { update_id: 4, message: message("/whoami") });

    expect(calls.some((call) => String(call.payload.text).includes("user_id: 42"))).toBe(true);
  });

  test("a deleted omp control is recreated once and used for later command replies", async () => {
    const deleted = true; // #99 was removed by the owner in Telegram
    let created = 0;
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "createForumTopic") return { message_thread_id: 500 + ++created };
        if (method === "sendMessage" && payload.message_thread_id === 99 && deleted) {
          throw new TgError("Bad Request: message thread not found", 400);
        }
        return { message_id: calls.length, date: 1, chat: { id: 42, type: "private" } };
      }) as TelegramCall,
    });

    // First command: the reply to deleted #99 fails, falls back to the origin, and forgets #99.
    await handleUpdate(host, { update_id: 60, message: message("/whoami", 7) });
    expect(loadAccess().controlThreadId).toBeUndefined();
    expect(calls.some((c) => c.method === "sendMessage" && c.payload.message_thread_id === 7 && String(c.payload.text).includes("user_id: 42"))).toBe(true);

    // Second command: one new control topic is created, persisted, and receives the reply.
    calls.length = 0;
    await handleUpdate(host, { update_id: 61, message: message("/whoami", 7) });
    await handleUpdate(host, { update_id: 62, message: message("/whoami", 7) });
    expect(created).toBe(1);
    expect(loadAccess().controlThreadId).toBe(501);
    const replies = calls.filter((c) => c.method === "sendMessage" && String(c.payload.text).includes("user_id: 42"));
    expect(replies.map((c) => c.payload.message_thread_id)).toEqual([501, 501]);
  });

  test("guides session commands entered outside a session topic", async () => {
    await handleUpdate(makeHost(), { update_id: 5, message: message("/stop") });

    expect(calls.at(-1)?.payload.text).toBe("Run /stop inside a session topic.");
  });

  test("delivers edited commands as agent turns instead of executing them", async () => {
    const sessionCommands: string[] = [];
    const delivered: TgMessage[] = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      handleSessionCommand: async (_msg, parsed) => {
        sessionCommands.push(parsed.name);
        return true;
      },
      deliverLocal: async (msg) => void delivered.push(msg),
    });

    await handleUpdate(host, { update_id: 6, edited_message: message("/stop") });

    expect(sessionCommands).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].edited_flag).toBe(true);
  });
  test("durably queues a local topic message and routed handling does not loop", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });
    const delivered: TgMessage[] = [];
    const states: string[] = [];
    const incoming = message("local durable", 7);
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      deliverLocal: async (msg) => void delivered.push(msg),
      reportDelivery: async (msg, state) => {
        states.push(state);
        if (state === "received") msg.bridge_status_id = 99;
      },
    });

    await handleUpdate(host, { update_id: 60, message: incoming });
    expect(delivered).toEqual([]);
    expect(states).toEqual(["received", "queued"]);
    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);

    await handleUpdate(host, { update_id: 60, message: incoming }, { routed: true });
    expect(delivered.map((msg) => msg.text)).toEqual(["local durable"]);
    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);
  });

  test("disabled DMs block private prompts but preserve group polling", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      dmPolicy: "disabled",
      allowFrom: ["42"],
      groups: { "-100": { requireMention: false, allowFrom: ["42"] } },
    });
    const promptCalls: string[] = [];
    const delivered: TgMessage[] = [];
    const deliveryStates: string[] = [];
    const reportDelivery: NonNullable<BridgeHost["reportDelivery"]> = async (_msg, state) => {
      deliveryStates.push(state);
    };
    const promptController = {
      handleCallback: async () => {
        promptCalls.push("callback");
        return false;
      },
      handleMessage: async () => {
        promptCalls.push("message");
        return false;
      },
    } as unknown as TelegramPromptController;
    const host = makeHost({
      isDaemon: false,
      promptController,
      reportDelivery,
      deliverLocal: async (msg) => {
        delivered.push(msg);
        await reportDelivery(msg, "accepted");
      },
    });

    await handleUpdate(host, { update_id: 61, message: message("private") });
    await handleUpdate(host, {
      update_id: 62,
      callback_query: { id: "private", from: { id: 42 }, message: { message_id: 1, chat: { id: 42, type: "private" } } },
    });
    expect(promptCalls).toEqual([]);
    // The button must stop spinning even though the action is refused.
    const answered = calls.find((call) => call.method === "answerCallbackQuery");
    expect(answered?.payload).toMatchObject({ callback_query_id: "private", show_alert: true });

    const groupMessage: TgMessage = {
      message_id: 2,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "group still works",
    };
    await handleUpdate(host, { update_id: 63, message: groupMessage });
    await handleUpdate(host, {
      update_id: 64,
      callback_query: { id: "group", from: { id: 42 }, message: { message_id: 2, chat: { id: -100, type: "supergroup" } } },
    });

    expect(promptCalls).toEqual(["message", "callback"]);
    expect(delivered.map((msg) => msg.text)).toEqual(["group still works"]);
    expect(deliveryStates).toEqual(["received", "accepted"]);
  });

  test("a direct delivery rejection reports failed after received", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      allowFrom: ["42"],
      groups: { "-100": { requireMention: false, allowFrom: ["42"] } },
    });
    const states: string[] = [];
    const host = makeHost({
      isDaemon: false,
      reportDelivery: async (_msg, state) => void states.push(state),
      deliverLocal: async () => {
        throw new Error("submit failed");
      },
    });
    const groupMessage: TgMessage = {
      message_id: 3,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "group fails closed",
    };

    await expect(handleUpdate(host, { update_id: 65, message: groupMessage })).rejects.toThrow("submit failed");
    expect(states).toEqual(["received", "failed"]);
  });


  test("only a revalidated routed card action bypasses group command policy", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      allowFrom: ["42"],
      topicsChat: "-100",
      groups: { "-100": { requireMention: true, allowFrom: ["42"] } },
    });
    saveRegistry({
      version: 1,
      chatId: "-100",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1, sessionId: "session-a" } },
    });
    const cardActions: Array<boolean | undefined> = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      ownThreadId: () => 7,
      sessionIdentity: () => ({ sessionId: "session-a" }),
      handleSessionCommand: async (_msg, _parsed, options) => {
        cardActions.push(options?.cardAction);
        return true;
      },
    });
    const command: TgMessage = {
      message_id: 70,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "/stop",
      is_topic_message: true,
      message_thread_id: 7,
      bridge_callback_id: sessionCardCallbackId({
        pid: process.pid,
        originPrivate: true,
        sessionId: "session-a",
        chatId: "-100",
        threadId: 7,
        queryId: "callback-70",
      }),
    };

    await handleUpdate(host, { update_id: 70, message: command }, { routed: true });
    await handleUpdate(host, { update_id: 71, message: { ...command, bridge_callback_id: undefined } });

    expect(cardActions).toEqual([true]);
  });

});

describe("cleanup command", () => {
  const seedStale = (chatId: string) =>
    saveRegistry({
      version: 1,
      chatId,
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 }, // dead pid → stale
        "101": { pid: process.pid, cwd: "/live", name: "live", claimedAt: 2 }, // alive → kept
        "99": { pid: 999999, cwd: "/ctl", name: "control", claimedAt: 3 }, // dead; excluded only in DM hosting (matches controlThreadId 99)
      },
    });

  test("bare /cleanup previews only stale topics, with tidy buttons, and acts on nothing", async () => {
    seedStale("42");
    await handleUpdate(makeHost(), { update_id: 10, message: message("/cleanup") });
    const preview = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Delete these 1 topic"));
    expect(String(preview?.payload.text)).toContain("#100 stale — /stale");
    expect(String(preview?.payload.text)).not.toContain("#101");
    expect(String(preview?.payload.text)).not.toContain("#99");
    const keyboard = keyboardOf(preview);
    expect(keyboard[0][0].callback_data.startsWith("cl:go:")).toBe(true);
    expect(keyboard[0][0].text).toContain("Delete 1 topic");
    expect(keyboard[1][0].callback_data.startsWith("cl:x:")).toBe(true);
    expect(calls.some((c) => c.method === "deleteForumTopic" || c.method === "closeForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]);
  });

  test("/cleanup go deletes stale DM topics and drops their registry entries", async () => {
    seedStale("42");
    await handleUpdate(makeHost(), { update_id: 11, message: message("/cleanup go") });
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(calls.some((c) => c.method === "closeForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 deleted 1 stale topic"))).toBe(true);
  });
  test("/cleanup go purges a DM topic Telegram reports gone via TOPIC_ID_INVALID", async () => {
    seedStale("42");
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "deleteForumTopic") throw new TgError("Bad Request: TOPIC_ID_INVALID", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 13, message: message("/cleanup go") });
    // The remote topic is already gone; reconcile it locally instead of failing forever.
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    const reply = calls.find((c) => String(c.payload.text ?? "").includes("🧹"));
    expect(String(reply?.payload.text)).toContain("🧹 deleted 1 stale topic");
    expect(String(reply?.payload.text)).not.toContain("failed");
  });

  test("/cleanup go closes stale group topics (control id is DM-scoped) and keeps entries", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 99 });
    seedStale("-100200");
    await handleUpdate(makeHost(), { update_id: 12, message: message("/cleanup go") });
    // controlThreadId 99 is an owner-DM thread; in a group host it must NOT protect
    // the numerically-matching stale group topic, so both 99 and 100 are closed.
    expect(calls.filter((c) => c.method === "closeForumTopic").map((c) => c.payload.message_thread_id)).toEqual([99, 100]);
    expect(calls.some((c) => c.method === "deleteForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]); // group entries kept, parked
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 2 stale topics"))).toBe(true);
  });

  test("/cleanup go treats an already-closed group topic as success (idempotent)", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 5 });
    saveRegistry({ version: 1, chatId: "-100200", threads: { "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 } } });
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "closeForumTopic") throw new TgError("Bad Request: TOPIC_NOT_MODIFIED", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 13, message: message("/cleanup go") });
    expect(calls.some((c) => c.method === "closeForumTopic")).toBe(true);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 1 stale topic"))).toBe(true);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("failed"))).toBe(false);
    expect(Object.keys(loadRegistry().threads)).toEqual(["100"]); // parked entry kept
  });

  test("/cleanup go counts a non-idempotent close error as failed and keeps the entry", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 5 });
    saveRegistry({ version: 1, chatId: "-100200", threads: { "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 } } });
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "closeForumTopic") throw new TgError("Bad Request: CHAT_ADMIN_REQUIRED", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 14, message: message("/cleanup go") });
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 0 stale topics (1 failed"))).toBe(true);
    expect(Object.keys(loadRegistry().threads)).toEqual(["100"]);
  });

  // A host whose sendMessage echoes a real Message so the preview registers a picker.
  const previewHost = (messageId: number) =>
    makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "sendMessage") return { message_id: messageId, date: 1, chat: { id: 42, type: "private" } };
        return undefined;
      }) as unknown as TelegramCall, // test double: mixed return branches
    });
  const previewButton = (row: number) =>
    keyboardOf(calls.find((c) => c.method === "sendMessage" && c.payload.reply_markup != null))[row][0].callback_data;

  test("the confirm tap tidies the previewed topics", async () => {
    seedStale("42");
    const host = previewHost(555);
    await handleUpdate(host, { update_id: 30, message: message("/cleanup") });
    const confirm = previewButton(0);
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 31,
      callback_query: { id: "cb1", from: { id: 42 }, data: confirm, message: { message_id: 555, chat: { id: 42, type: "private" } } },
    });
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("🧹 deleted 1 stale topic"))).toBe(true);
  });

  test("the confirm tap spares a topic that went stale after the preview", async () => {
    // Preview time: only 100 is stale; 101 is a live session.
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 },
        "101": { pid: process.pid, cwd: "/live", name: "live", claimedAt: 2 },
      },
    });
    const host = previewHost(600);
    await handleUpdate(host, { update_id: 40, message: message("/cleanup") });
    const confirm = previewButton(0);
    // 101 exits between preview and tap — it is now stale but was never previewed.
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 },
        "101": { pid: 999999, cwd: "/live", name: "live", claimedAt: 2 },
      },
    });
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 41,
      callback_query: { id: "cb5", from: { id: 42 }, data: confirm, message: { message_id: 600, chat: { id: 42, type: "private" } } },
    });
    // Only the previewed topic 100 is deleted; the newly-stale, unpreviewed 101 survives.
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(Object.keys(loadRegistry().threads)).toEqual(["101"]);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("🧹 deleted 1 stale topic"))).toBe(true);
  });

  test("the cancel tap dismisses the preview and touches nothing", async () => {
    seedStale("42");
    const host = previewHost(556);
    await handleUpdate(host, { update_id: 32, message: message("/cleanup") });
    const cancel = previewButton(1);
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 33,
      callback_query: { id: "cb2", from: { id: 42 }, data: cancel, message: { message_id: 556, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "deleteForumTopic" || c.method === "closeForumTopic")).toBe(false);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("Cleanup cancelled"))).toBe(true);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]);
  });

  test("rejects a cleanup tap from a non-owner", async () => {
    const host = previewHost(557);
    await handleUpdate(host, {
      update_id: 34,
      callback_query: { id: "cb3", from: { id: 99 }, data: "cl:go:whatever", message: { message_id: 557, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "answerCallbackQuery" && String(c.payload.text).includes("restricted to the paired owner"))).toBe(true);
    expect(calls.some((c) => c.method === "deleteForumTopic")).toBe(false);
  });

  test("reports an expired cleanup when the nonce is unknown", async () => {
    const host = previewHost(558);
    await handleUpdate(host, {
      update_id: 35,
      callback_query: { id: "cb4", from: { id: 42 }, data: "cl:go:missing", message: { message_id: 558, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "answerCallbackQuery" && String(c.payload.text).includes("This cleanup expired"))).toBe(true);
  });

  test("an oversized preview splits, keeps the keyboard on the last part, and stays tappable", async () => {
    // 200 stale topics is an ordinary long-lived bridge; the listing is unbounded.
    const threads: Record<string, { pid: number; cwd: string; name: string; claimedAt: number }> = {};
    for (let i = 0; i < 200; i++) {
      threads[String(200 + i)] = { pid: 999999, cwd: `/work/project-${i}`, name: `project-${i}`, claimedAt: 1 };
    }
    saveRegistry({ version: 1, chatId: "42", threads });

    const sends: Array<{ id: number; payload: Record<string, unknown> }> = [];
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method !== "sendMessage") return undefined;
        const id = 700 + sends.length;
        sends.push({ id, payload });
        return { message_id: id, date: 1, chat: { id: 42, type: "private" } };
      }) as unknown as TelegramCall, // test double: mixed return branches
    });
    await handleUpdate(host, { update_id: 50, message: message("/cleanup") });

    // The reply lands in the control topic; the origin gets a one-line redirect notice.
    const parts = sends.filter((send) => Number(send.payload.message_thread_id) === 99);
    expect(parts.length).toBeGreaterThan(1); // a single sendMessage would have been rejected as too long
    expect(parts.every((send) => String(send.payload.text).length <= 4096)).toBe(true);
    expect(parts.slice(0, -1).every((send) => send.payload.reply_markup === undefined)).toBe(true);

    // The picker is bound to the part that carries the buttons, so the tap still works.
    const keyboardPart = parts.at(-1)!;
    const confirm = keyboardOf(keyboardPart)[0][0].callback_data;
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 51,
      callback_query: { id: "cb6", from: { id: 42 }, data: confirm, message: { message_id: keyboardPart.id, chat: { id: 42, type: "private" } } },
    });
    expect(calls.filter((c) => c.method === "deleteForumTopic")).toHaveLength(200);
    expect(Object.keys(loadRegistry().threads)).toEqual([]);
  });
});

describe("bot command surface", () => {
  const names = (menu: ReadonlyArray<{ command: string }>): string[] => menu.map((c) => c.command);
  const recorder = () => {
    const recorded: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const call: TelegramCall = async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
      recorded.push({ method, payload });
      return undefined!;
    };
    return { recorded, call };
  };

  test("the full menu drops /switch and the public menu is the pairing essentials", () => {
    expect(names(BOT_COMMANDS)).toContain("model");
    expect(names(BOT_COMMANDS)).not.toContain("switch");
    expect(names(PUBLIC_BOT_COMMANDS)).toEqual(["start"]);
    for (const cmd of names(PUBLIC_BOT_COMMANDS)) expect(names(BOT_COMMANDS)).toContain(cmd);
  });

  test("syncBotCommands scopes the minimal menu to everyone and the full menu to the owner", async () => {
    const { recorded, call } = recorder();
    await syncBotCommands(call, "42");
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual({ method: "setMyCommands", payload: { commands: PUBLIC_BOT_COMMANDS, scope: { type: "all_private_chats" } } });
    expect(recorded[1]).toEqual({ method: "setMyCommands", payload: { commands: BOT_COMMANDS, scope: { type: "chat", chat_id: 42 } } });
  });

  test("syncBotCommands skips the owner scope when unpaired", async () => {
    const { recorded, call } = recorder();
    await syncBotCommands(call, undefined);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].payload.scope).toEqual({ type: "all_private_chats" });
  });

  test("owner /help is derived from the table — renders session commands, drops /switch", async () => {
    await handleUpdate(makeHost(), { update_id: 20, message: message("/help") });
    const help = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("/model"))?.payload.text as string;
    expect(help).toContain("/spawn new <branch>");
    expect(help).toContain("/thinking [level]");
    expect(help).toContain("/context");
    expect(help).not.toContain("/switch");
  });
});

describe("status surfaces the DM user-topic-creation setting", () => {
  let prevHerdr: string | undefined;
  // runHerdr throws outside a herdr pane, so /status deterministically takes its
  // catch path here — no subprocess — and the warning must appear in either branch.
  beforeEach(() => {
    prevHerdr = process.env.HERDR_ENV;
    delete process.env.HERDR_ENV;
  });
  afterEach(() => {
    if (prevHerdr === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = prevHerdr;
  });

  test("/status warns when the bot lets users create DM topics", async () => {
    await handleUpdate(makeHost({ botAllowsUserTopics: () => true }), { update_id: 40, message: message("/status") });
    const reply = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Paired owner"));
    expect(String(reply?.payload.text)).toContain("Users can create DM topics");
  });

  test("/status omits the warning when users cannot create DM topics", async () => {
    await handleUpdate(makeHost({ botAllowsUserTopics: () => false }), { update_id: 41, message: message("/status") });
    const reply = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Paired owner"));
    expect(String(reply?.payload.text)).not.toContain("Users can create DM topics");
  });
});

describe("cleanup selection (#67)", () => {
  const entry = (name: string, claimedAt: number, sessionFile?: string): ThreadEntry => ({
    pid: 4242,
    cwd: `/w/${name}`,
    name,
    claimedAt,
    ...(sessionFile === undefined ? {} : { sessionFile }),
  });

  test("bad input prints usage rather than cleaning everything", () => {
    // In a DM host `/cleanup go` deletes irreversibly, so an argument the
    // parser does not understand must never fall through to "all".
    expect(parseCleanupArgs("nonsense")).toBeUndefined();
    expect(parseCleanupArgs("go 10071 banana")).toBeUndefined();
    expect(parseCleanupArgs("go -5")).toBeUndefined();
    expect(parseCleanupArgs("go never-ran extra")).toBeUndefined();
  });

  test("the grammar", () => {
    expect(parseCleanupArgs("")).toEqual({ kind: "preview" });
    expect(parseCleanupArgs("  ")).toEqual({ kind: "preview" });
    expect(parseCleanupArgs("go")).toEqual({ kind: "all" });
    expect(parseCleanupArgs("go never-ran")).toEqual({ kind: "never-ran" });
    expect(parseCleanupArgs("go 10071 10073")).toEqual({ kind: "ids", ids: [10071, 10073] });
  });

  test("naming ids cleans only those — the case that forced a hand-written script", () => {
    // The incident: 83 topics minutes old alongside one project topic from eight
    // days earlier. `/cleanup go` would have deleted all of them, irreversibly,
    // so the only safe remedy was scripting the deletions by id outside the tool.
    const stale: Array<[number, ThreadEntry]> = [
      [9549, entry("veltrosecurity", 1_000)],
      [10071, entry("conductor", 2_000)],
      [10073, entry("conductor", 3_000)],
    ];
    const chosen = selectCleanupTargets(stale, { kind: "ids", ids: [10071, 10073] }, 10_000);
    expect(chosen.map(([id]) => id)).toEqual([10071, 10073]);
  });

  test("an id that is no longer stale selects nothing, never something else", () => {
    const stale: Array<[number, ThreadEntry]> = [[10071, entry("conductor", 2_000)]];
    expect(selectCleanupTargets(stale, { kind: "ids", ids: [99999] }, 10_000)).toEqual([]);
  });

  test("never-ran selects exactly the topics whose session wrote no transcript", () => {
    // The crash-loop signature: a recorded session file that does not exist.
    const stale: Array<[number, ThreadEntry]> = [
      [9549, entry("veltrosecurity", 1_000, join(dir, "real.jsonl"))],
      [10071, entry("conductor", 2_000, "/does/not/exist-1.jsonl")],
      [10073, entry("conductor", 3_000, "/does/not/exist-2.jsonl")],
      [10075, entry("legacy-no-sessionfile", 4_000)],
    ];
    writeFileSync(join(dir, "real.jsonl"), "{}\n");
    const chosen = selectCleanupTargets(stale, { kind: "never-ran" }, 10_000);
    expect(chosen.map(([id]) => id)).toEqual([10071, 10073]);
  });

  test("a claim with no recorded session file is history, not a crash", () => {
    // Older-format claims record no session file. Absence of evidence must not
    // become evidence of a crash, or a legacy topic gets swept up.
    const classified = classifyStale([[10075, entry("legacy", 1_000)]], 10_000);
    expect(classified[0]?.reason).toBe("ended");
  });

  test("the preview says which is which, and how old", () => {
    writeFileSync(join(dir, "real.jsonl"), "{}\n");
    const [ranTopic] = classifyStale([[9549, entry("veltrosecurity", 0, join(dir, "real.jsonl"))]], 8 * 24 * 3_600_000);
    const [neverRan] = classifyStale([[10071, entry("conductor", 0, "/nope.jsonl")]], 120_000);
    expect(cleanupPreviewLine(neverRan!)).toContain("session never ran");
    expect(cleanupPreviewLine(neverRan!)).toContain("recent");
    expect(cleanupPreviewLine(neverRan!)).toContain("2m ago");
    expect(cleanupPreviewLine(ranTopic!)).not.toContain("session never ran");
    expect(cleanupPreviewLine(ranTopic!)).toContain("h ago");
  });
});
