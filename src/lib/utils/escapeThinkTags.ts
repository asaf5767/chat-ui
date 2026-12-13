/**
 * Reasoning that arrives on its own channel (`reasoning_content` and friends) is
 * wrapped in `<think>…</think>` for the UI, so a literal tag the model writes
 * inside it (e.g. while reasoning about Qwen's `<think></think>` soft switch)
 * would close the block early and spill the rest of the trace into the answer.
 * A zero-width space after the `<` keeps it reading the same while no think
 * parser matches it. Stored reasoning always keeps the escaped form; the escape
 * is undone only where reasoning is echoed back to a provider, which may
 * require the trace byte for byte. A tag that already has zero-width spaces
 * after its `<` gets one more, so unescaping restores it exactly.
 */
const ZWSP = "\u200B";
const TAG_REGEX = /<(\u200B*\/?think>)/gi;
const ESCAPED_TAG_REGEX = /<\u200B(\u200B*\/?think>)/gi;
const TAGS = ["<think>", "</think>"];

export function escapeThinkTags(text: string): string {
	return text.replace(TAG_REGEX, `<${ZWSP}$1`);
}

export function unescapeThinkTags(text: string): string {
	return text.replace(ESCAPED_TAG_REGEX, "<$1");
}

const LEADING_CLOSER = /^[ \t\r\n]*<\/think>/i;

/**
 * Close a think block opened from a separate reasoning channel.
 * `flushed` is the escaper tail that still belongs inside the block.
 * A content delta may already start with `</think>` — some providers send both
 * `reasoning_content` and a content chunk that begins with the closer. Prepending
 * another one leaves a literal tag in the answer. A closer with only whitespace
 * around it contributes no answer text.
 */
export function closeOpenThinkBlock(
	content: string,
	flushed: string
): { closer: string; rest: string } {
	const closer = `${flushed}</think>`;
	const match = LEADING_CLOSER.exec(content);
	if (!match) return { closer, rest: content };
	const rest = content.slice(match[0].length);
	return { closer, rest: rest.trim() === "" ? "" : rest };
}

/** length of the longest suffix of `text` that could still grow into a tag */
function partialTagLength(text: string): number {
	const start = text.lastIndexOf("<");
	if (start === -1) return 0;
	const tail = text
		.slice(start)
		.toLowerCase()
		.replace(/^<\u200B*/, "<");
	return TAGS.some((tag) => tag.length > tail.length && tag.startsWith(tail))
		? text.length - start
		: 0;
}

/**
 * Streaming variant: a tag can be split across deltas, so a trailing partial
 * tag is held until the next push or flush decides it.
 */
export function createThinkTagEscaper() {
	let held = "";
	return {
		push(chunk: string): string {
			const text = held + chunk;
			const keep = partialTagLength(text);
			held = text.slice(text.length - keep);
			return escapeThinkTags(text.slice(0, text.length - keep));
		},
		flush(): string {
			const text = held;
			held = "";
			return text;
		},
	};
}
