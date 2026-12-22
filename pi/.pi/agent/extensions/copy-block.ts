import {
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionContext,
	highlightCode,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

type Block = { lang: string; code: string };

const FENCE =
	/^ {0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n {0,3}\1[`~]*[ \t]*$/gm;
const TABLE =
	/^.*\|.*\n {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*(?:\n.*\|.*)*/gm;
const QUOTE = /^ {0,3}>.*(?:\n {0,3}>.*)*/gm;

function extractBlocks(markdown: string): Block[] {
	const fences = [...markdown.matchAll(FENCE)];
	const inside = (ms: RegExpExecArray[], i: number) =>
		ms.some((m) => i >= m.index && i < m.index + m[0].length);
	const quotes = [...markdown.matchAll(QUOTE)].filter(
		(q) => !inside(fences, q.index),
	);
	const tables = [...markdown.matchAll(TABLE)].filter(
		(t) =>
			t[0].split("\n")[1].includes("|") &&
			!inside(fences, t.index) &&
			!inside(quotes, t.index),
	);
	return [
		...fences.map((m) => ({
			index: m.index,
			lang: m[2].trim().split(/\s+/)[0] ?? "",
			code: m[3],
		})),
		...tables.map((m) => ({ index: m.index, lang: "table", code: m[0] })),
		...quotes.map((m) => ({
			index: m.index,
			lang: "quote",
			code: m[0].replace(/^ {0,3}> ?/gm, ""),
		})),
	]
		.sort((a, b) => a.index - b.index)
		.map(({ lang, code }) => ({ lang, code }));
}

function lastAssistantBlocks(ctx: ExtensionContext): Block[] {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "assistant")
			continue;
		const text = entry.message.content
			.filter((c) => c.type === "text")
			.map((c) => c.text)
			.join("\n\n");
		const blocks = extractBlocks(text);
		if (blocks.length > 0) return blocks;
	}
	return [];
}

const PREVIEW_LINES = 20;

function pickBlock(
	ctx: ExtensionContext,
	blocks: Block[],
): Promise<number | undefined> {
	return ctx.ui.custom<number | undefined>((tui, theme, keybindings, done) => {
		let selected = 0;
		const highlighted = blocks.map((b) =>
			highlightCode(
				b.code,
				b.lang === "table" || b.lang === "quote" ? "markdown" : b.lang,
			),
		);
		const border = (width: number) => theme.fg("border", "─".repeat(width));

		return {
			render(width: number): string[] {
				const list = blocks.map((b, i) => {
					const lines = b.code.split("\n");
					const label = `${i + 1}. ${(b.lang || "text").padEnd(6)} ${theme.fg("dim", `${lines.length}L`)}  ${lines[0]?.trim() ?? ""}`;
					return i === selected
						? theme.fg("accent", `› ${label}`)
						: `  ${label}`;
				});
				const code = highlighted[selected] ?? [];
				const preview = code.slice(0, PREVIEW_LINES).map((l) => `  ${l}`);
				if (code.length > PREVIEW_LINES) {
					preview.push(
						theme.fg("dim", `  … ${code.length - PREVIEW_LINES} more lines`),
					);
				}
				return [
					border(width),
					theme.fg("accent", theme.bold("Copy code block")),
					...list,
					border(width),
					...preview,
					border(width),
					theme.fg("dim", "↑↓ move · 1-9 pick · enter copy · esc cancel"),
				].map((l) => truncateToWidth(l, width));
			},
			handleInput(data: string) {
				if (keybindings.matches(data, "tui.select.up")) {
					selected = (selected - 1 + blocks.length) % blocks.length;
				} else if (keybindings.matches(data, "tui.select.down")) {
					selected = (selected + 1) % blocks.length;
				} else if (keybindings.matches(data, "tui.select.confirm")) {
					return done(selected);
				} else if (keybindings.matches(data, "tui.select.cancel")) {
					return done(undefined);
				} else if (/^[1-9]$/.test(data) && Number(data) <= blocks.length) {
					return done(Number(data) - 1);
				} else {
					return;
				}
				tui.requestRender();
			},
			invalidate() {},
		};
	});
}

async function copyBlock(args: string, ctx: ExtensionContext) {
	const blocks = lastAssistantBlocks(ctx);
	if (blocks.length === 0) {
		ctx.ui.notify(
			"No code blocks, tables or quotes in recent messages",
			"warning",
		);
		return;
	}

	let index = Number.parseInt(args.trim(), 10) - 1;
	if (Number.isNaN(index) && blocks.length === 1) index = 0;
	if (Number.isNaN(index)) {
		const choice = await pickBlock(ctx, blocks);
		if (choice === undefined) return;
		index = choice;
	}

	const block = blocks[index];
	if (!block) {
		ctx.ui.notify(`No block ${index + 1} (have ${blocks.length})`, "error");
		return;
	}
	try {
		await copyToClipboard(block.code);
		ctx.ui.notify(`Copied block ${index + 1}`, "info");
	} catch (error) {
		ctx.ui.notify(`Copy failed: ${error}`, "error");
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("copy-block", {
		description:
			"Copy a code block, table or block quote from the latest assistant message that has one",
		handler: copyBlock,
	});
	pi.registerShortcut("ctrl+shift+x", {
		description: "Copy a code block",
		handler: (ctx) => copyBlock("", ctx),
	});
}
