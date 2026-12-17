import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Check = {
	name: string;
	bucket: "pass" | "fail" | "pending" | "skipping" | "cancel";
	link: string;
	workflow: string;
};

const POLL_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const TIMEOUT_MS = 60 * 60_000;
const STATUS_KEY = "watch-pr-checks";

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});

export function logsCommand(check: Check): string {
	const m = check.link.match(
		/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/job\/(\d+)/,
	);
	if (!m) return `(not a GitHub Actions job; see ${check.link})`;
	return `gh run view ${m[2]} -R ${m[1]} --job ${m[3]} --log-failed`;
}

export function failurePrompt(target: string, failed: Check[]): string {
	const lines = failed.map((c) => {
		const label = c.workflow ? `${c.workflow} / ${c.name}` : c.name;
		return `- ${label}: \`${logsCommand(c)}\``;
	});
	return [
		`CI checks failed on PR ${target}. Fetch the logs for each failed job, then find the cause:`,
		...lines,
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	let controller: AbortController | undefined;

	function stop(ctx: ExtensionContext) {
		controller?.abort();
		controller = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}

	async function watch(
		hint: string,
		ctx: ExtensionContext,
		signal: AbortSignal,
	) {
		const target = hint || "for the current branch";
		const args = ["pr", "checks", ...(hint ? [hint] : [])];
		let backoff = POLL_MS;
		const deadline = Date.now() + TIMEOUT_MS;

		while (!signal.aborted) {
			if (Date.now() >= deadline) {
				stop(ctx);
				ctx.ui.notify("watch-pr-checks: gave up after 1h", "warning");
				return;
			}
			const res = await pi.exec(
				"gh",
				[...args, "--json", "name,bucket,link,workflow"],
				{ signal, timeout: 60_000 },
			);
			if (signal.aborted) return;

			let checks: Check[] | undefined;
			try {
				checks = JSON.parse(res.stdout);
			} catch {}

			if (!Array.isArray(checks)) {
				if (res.stderr.includes("no checks reported")) {
					ctx.ui.setStatus(STATUS_KEY, "CI: waiting for checks");
					await sleep(POLL_MS, signal);
					continue;
				}
				const msg = res.stderr.trim().split("\n")[0] || `exit ${res.code}`;
				ctx.ui.setStatus(
					STATUS_KEY,
					`CI: gh error, retry in ${Math.round(backoff / 1000)}s`,
				);
				ctx.ui.notify(`watch-pr-checks: ${msg}`, "warning");
				await sleep(Math.min(backoff, deadline - Date.now()), signal);
				backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
				continue;
			}
			backoff = POLL_MS;

			const failed = checks.filter((c) => c.bucket === "fail");
			if (failed.length) {
				stop(ctx);
				ctx.ui.notify(`${failed.length} PR check(s) failed`, "error");
				const prompt = failurePrompt(target, failed);
				if (ctx.isIdle()) pi.sendUserMessage(prompt);
				else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
				return;
			}

			const pending = checks.filter((c) => c.bucket === "pending").length;
			if (pending === 0) {
				stop(ctx);
				ctx.ui.notify(`All ${checks.length} PR checks finished`, "info");
				return;
			}
			ctx.ui.setStatus(
				STATUS_KEY,
				`CI: ${checks.length - pending}/${checks.length} done`,
			);
			await sleep(POLL_MS, signal);
		}
	}

	pi.on("session_shutdown", (_event, ctx) => stop(ctx));

	pi.registerCommand("watch-pr-checks", {
		description:
			"Poll PR checks; prompt the agent with log commands on failure. Args: [pr|url|branch] or 'stop'",
		handler: async (args, ctx) => {
			const hint = args.trim();
			if (hint === "stop") {
				const wasRunning = !!controller;
				stop(ctx);
				ctx.ui.notify(
					wasRunning ? "Stopped watching PR checks" : "Not watching",
					"info",
				);
				return;
			}
			stop(ctx);
			const own = new AbortController();
			controller = own;
			ctx.ui.setStatus(STATUS_KEY, "CI: starting");
			watch(hint, ctx, own.signal).catch((error) => {
				if (controller === own) stop(ctx);
				ctx.ui.notify(`watch-pr-checks failed: ${error.message}`, "error");
			});
		},
	});
}
