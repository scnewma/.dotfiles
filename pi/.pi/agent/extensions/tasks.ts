import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";
import {
	closeSync,
	createWriteStream,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	type WriteStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

type Task = {
	id: string;
	kind: "command" | "monitor";
	command: string;
	description: string;
	outputFile: string;
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	killedBy?: "agent" | "user";
	waiters: number;
	pendingLines: string[];
	partialLine: string;
	proc: ChildProcess;
	log: WriteStream;
	done: Promise<void>;
};

const MAX_WAIT_MS = 60 * 60_000;
const MONITOR_FLUSH_MS = 1_000;
const MONITOR_MAX_LINES_PER_FLUSH = 50;
const KILL_GRACE_MS = 3_000;

export function tail(file: string, maxBytes: number, maxLines: number) {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return "";
	}
	try {
		const size = fstatSync(fd).size;
		const len = Math.min(size, maxBytes);
		const buf = Buffer.alloc(len);
		readSync(fd, buf, 0, len, size - len);
		const lines = buf.toString("utf8").split("\n");
		if (len < size) lines.shift();
		return lines.slice(-maxLines).join("\n").trimEnd();
	} finally {
		closeSync(fd);
	}
}

function status(t: Task) {
	if (!t.endedAt) return "running";
	if (t.killedBy) return `killed by ${t.killedBy}`;
	if (t.signal) return `terminated by signal ${t.signal}`;
	return `exit code ${t.exitCode}`;
}

function elapsed(t: Task) {
	return `${(((t.endedAt ?? Date.now()) - t.startedAt) / 1000).toFixed(1)}s`;
}

function snapshot(t: Task, lines = 40) {
	const out = tail(t.outputFile, 8_000, lines);
	return [
		`Task ${t.id} [${t.kind}] ${status(t)} after ${elapsed(t)}: ${t.description}`,
		out ? `Last output:\n${out}` : "No output.",
		`Full log: ${t.outputFile}`,
	].join("\n");
}

export function summary(tasks: Iterable<Task>) {
	const running = [...tasks].filter((t) => !t.endedAt);
	if (!running.length) return undefined;
	const n = (kind: Task["kind"]) =>
		running.filter((t) => t.kind === kind).length;
	const parts = (["command", "monitor"] as const)
		.map((kind) => [n(kind), kind] as const)
		.filter(([c]) => c)
		.map(([c, w]) => `${c} ${w}${c === 1 ? "" : "s"}`);
	return `◎ ${parts.join(" · ")} still running · /tasks`;
}

type Store = {
	tasks: Map<string, Task>;
	nextId: number;
	pi?: ExtensionAPI;
	ui?: ExtensionContext;
	queue: [string, boolean][];
};

// Lives on globalThis so running tasks survive /reload, which re-creates this extension.
const shared = globalThis as Record<symbol, Store | undefined>;
const STORE_KEY = Symbol.for("pi-tasks");
const store: Store = shared[STORE_KEY] ?? {
	tasks: new Map(),
	nextId: 1,
	queue: [],
};
shared[STORE_KEY] = store;

export default function (pi: ExtensionAPI) {
	const { tasks } = store;
	const logDir = join(tmpdir(), "pi-tasks", String(process.pid));

	const refresh = () => {
		const ui = store.ui;
		if (!ui?.hasUI) return;
		const line = summary(tasks.values());
		ui.ui.setWidget(
			"tasks",
			line ? [ui.ui.theme.fg("muted", line)] : undefined,
		);
	};

	const tell = (content: string, wake: boolean) => {
		if (!store.pi) return void store.queue.push([content, wake]);
		store.pi.sendMessage(
			{ customType: "task", content, display: true },
			wake
				? { triggerTurn: true, deliverAs: "steer" }
				: { deliverAs: "nextTurn" },
		);
	};

	const kill = (t: Task, by: "agent" | "user") => {
		if (t.endedAt) return;
		t.killedBy ??= by;
		const pid = t.proc.pid;
		if (!pid) return;
		try {
			process.kill(-pid, "SIGTERM");
		} catch {}
		setTimeout(() => {
			if (t.endedAt) return;
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
		}, KILL_GRACE_MS).unref();
	};

	const flushMonitor = (t: Task) => {
		if (!t.pendingLines.length) return;
		const lines = t.pendingLines.splice(0);
		if (lines.length > MONITOR_MAX_LINES_PER_FLUSH) {
			kill(t, "agent");
			tell(
				`[monitor ${t.id}: ${t.description}] stopped: it printed ${lines.length} lines in ${MONITOR_FLUSH_MS}ms. Restart it with a tighter filter (grep --line-buffered).`,
				true,
			);
			return;
		}
		tell(`[monitor ${t.id}: ${t.description}]\n${lines.join("\n")}`, true);
	};

	const start = (
		command: string,
		description: string,
		monitor: boolean,
		cwd: string,
	) => {
		mkdirSync(logDir, { recursive: true });
		const id = `t${store.nextId++}`;
		const outputFile = join(logDir, `${id}.log`);
		const log = createWriteStream(outputFile);
		const proc = spawn("bash", ["-c", command], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let resolveDone!: () => void;
		const t: Task = {
			id,
			kind: monitor ? "monitor" : "command",
			command,
			description,
			outputFile,
			startedAt: Date.now(),
			waiters: 0,
			pendingLines: [],
			partialLine: "",
			proc,
			log,
			done: new Promise((r) => (resolveDone = r)),
		};
		tasks.set(id, t);

		const flushTimer = monitor
			? setInterval(() => flushMonitor(t), MONITOR_FLUSH_MS)
			: undefined;
		const onData = (chunk: Buffer) => {
			log.write(chunk);
			if (!monitor) return;
			const parts = (t.partialLine + chunk.toString("utf8")).split("\n");
			t.partialLine = parts.pop() ?? "";
			t.pendingLines.push(...parts.filter((l) => l.trim()));
		};
		proc.stdout?.on("data", onData);
		proc.stderr?.on("data", onData);
		proc.on("error", (err) => log.write(`\n[spawn error] ${err.message}\n`));
		proc.on("close", (code, signal) => {
			clearInterval(flushTimer);
			t.endedAt = Date.now();
			t.exitCode = code;
			t.signal = signal;
			if (t.partialLine.trim()) t.pendingLines.push(t.partialLine);
			log.end();
			refresh();
			resolveDone();
			if (tasks.get(t.id) !== t || t.killedBy === "agent") return;
			if (monitor && t.killedBy !== "user") flushMonitor(t);
			if (t.killedBy === "user") {
				tell(
					`Task ${t.id} (${t.description}) was killed by the user. Do not restart it.`,
					false,
				);
			} else if (t.waiters === 0) {
				tell(`Background ${snapshot(t, 20)}`, true);
			}
		});
		refresh();
		return t;
	};

	const pane = async (ctx: ExtensionContext) => {
		if (!tasks.size) return ctx.ui.notify("No background tasks", "info");
		const list = [...tasks.values()].reverse();
		const labels = list.map(
			(t) =>
				`${t.id}  ${t.endedAt ? "○" : "●"} ${t.kind.padEnd(7)} ${elapsed(t).padStart(7)}  ${t.description}  (${status(t)})`,
		);
		const pick = await ctx.ui.select("Background tasks", labels);
		const t = pick ? list[labels.indexOf(pick)] : undefined;
		if (!t) return;
		const action = await ctx.ui.select(
			`${t.id}: ${t.command}`,
			t.endedAt ? ["View output"] : ["View output", "Kill"],
		);
		if (action === "Kill") kill(t, "user");
		if (action === "View output")
			await ctx.ui.editor(
				`${t.id} output (${t.outputFile})`,
				tail(t.outputFile, 64_000, 500),
			);
	};

	pi.on("session_start", (_e, ctx) => {
		store.pi = pi;
		store.ui = ctx;
		for (const [content, wake] of store.queue.splice(0)) tell(content, wake);
		refresh();
	});

	pi.on("session_shutdown", (event) => {
		if (event.reason !== "reload") {
			for (const t of tasks.values()) kill(t, "user");
			tasks.clear();
			store.queue.length = 0;
			refresh();
		}
		store.pi = undefined;
		store.ui = undefined;
	});

	pi.registerTool({
		name: "task_run",
		label: "Task Run",
		description:
			"Start a shell command as a background task and return its task id at once. The conversation continues while it runs. When it exits, a completion message with its exit code and last output arrives on its own. With monitor: true, every non-empty output line becomes a message that wakes the agent; use it for log tails, CI watching, or polling loops, and filter with `grep --line-buffered`.",
		promptSnippet:
			"Run long shell commands (dev servers, builds, test suites, watchers) in the background",
		promptGuidelines: [
			"Use task_run instead of bash with `&`, nohup, or long timeouts for dev servers, watchers, slow builds, and long test runs.",
			"After task_run, keep working. Do not poll with sleep: completion arrives as a message, or call task_output with timeout_ms to block.",
			"Keep task_run monitor commands selective (grep --line-buffered, awk), because each output line wakes the agent.",
			"Do not restart a task that the user killed.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to run" }),
			description: Type.String({
				description: "Short label for the task (3 to 6 words)",
			}),
			monitor: Type.Optional(
				Type.Boolean({
					description:
						"Stream each output line to the conversation as an event (default false)",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const t = start(
				params.command,
				params.description,
				params.monitor ?? false,
				ctx.cwd,
			);
			return {
				content: [
					{
						type: "text",
						text: `Started ${t.kind} ${t.id}. Output log: ${t.outputFile}`,
					},
				],
				details: { id: t.id, outputFile: t.outputFile },
			};
		},
	});

	pi.registerTool({
		name: "task_output",
		label: "Task Output",
		description: `Get status and recent output of background tasks. Omit timeout_ms for an instant snapshot. A positive timeout_ms (max ${MAX_WAIT_MS}) waits until all listed tasks finish, the timeout passes, or the user sends a message. If the wait ends while a task still runs, leave it alone: its completion message arrives on its own.`,
		parameters: Type.Object({
			task_ids: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }),
			timeout_ms: Type.Optional(Type.Integer({ minimum: 0 })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const found = params.task_ids.map((id) => tasks.get(id));
			const missing = params.task_ids.filter((_, i) => !found[i]);
			if (missing.length)
				throw new Error(`Unknown task id(s): ${missing.join(", ")}`);
			const list = found as Task[];
			const timeout = Math.min(params.timeout_ms ?? 0, MAX_WAIT_MS);
			if (timeout > 0 && list.some((t) => !t.endedAt)) {
				for (const t of list) t.waiters++;
				try {
					await new Promise<void>((resolve) => {
						const finish = () => {
							clearTimeout(timer);
							clearInterval(poll);
							signal?.removeEventListener("abort", finish);
							resolve();
						};
						const timer = setTimeout(finish, timeout);
						const poll = setInterval(() => {
							if (ctx.hasPendingMessages()) finish();
						}, 250);
						signal?.addEventListener("abort", finish, { once: true });
						Promise.all(list.map((t) => t.done)).then(finish);
					});
				} finally {
					for (const t of list) t.waiters--;
				}
			}
			return {
				content: [
					{ type: "text", text: list.map((t) => snapshot(t)).join("\n\n") },
				],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "task_kill",
		label: "Task Kill",
		description:
			"Stop a background task (SIGTERM, then SIGKILL). Succeeds if the task is already finished.",
		parameters: Type.Object({ task_id: Type.String() }),
		async execute(_id, params) {
			const t = tasks.get(params.task_id);
			if (!t) throw new Error(`Unknown task id: ${params.task_id}`);
			kill(t, "agent");
			await Promise.race([
				t.done,
				new Promise((r) => setTimeout(r, KILL_GRACE_MS + 1_000)),
			]);
			return {
				content: [{ type: "text", text: snapshot(t, 10) }],
				details: undefined,
			};
		},
	});

	pi.registerCommand("tasks", {
		description: "List background tasks; view output or kill one",
		handler: async (_args, ctx) => pane(ctx),
	});

	pi.registerShortcut("alt+g", {
		description: "Open the background tasks pane",
		handler: async (ctx) => pane(ctx),
	});
}
