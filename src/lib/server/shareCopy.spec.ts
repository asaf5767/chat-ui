import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { collections, ready } from "$lib/server/database";
import {
	cleanupTestData,
	createTestConversation,
	createTestUser,
} from "./api/__tests__/testHelpers";
import { POST } from "../../routes/conversation/[id]/share/+server";

beforeAll(async () => {
	await ready;
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
});

async function uploadAttachment(filename: string, bytes: Buffer, conversationId: string) {
	await new Promise<void>((resolve, reject) => {
		const upload = collections.bucket.openUploadStream(filename, {
			metadata: { conversation: conversationId, mime: "text/plain" },
		});
		upload.on("error", reject);
		upload.on("finish", () => resolve());
		upload.end(bytes);
	});
}

describe("POST /conversation/[id]/share attachments", () => {
	it("does not return the share link until attachment copies have finished", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals, {
			messages: [],
			title: "With a file",
		});
		const bytes = Buffer.from("shared-attachment-bytes");
		const suffix = "deadbeef";
		await uploadAttachment(`${conv._id.toString()}-${suffix}`, bytes, conv._id.toString());

		const releaseFinish: Array<() => void> = [];
		const originalOpenUpload = collections.bucket.openUploadStream.bind(collections.bucket);
		vi.spyOn(collections.bucket, "openUploadStream").mockImplementation((filename, options) => {
			const stream = originalOpenUpload(filename, options);
			const emit = stream.emit.bind(stream);
			stream.emit = ((event: string | symbol, ...args: unknown[]) => {
				if (event === "finish") {
					releaseFinish.push(() => {
						emit(event, ...args);
					});
					return true;
				}
				return emit(event, ...args);
			}) as typeof stream.emit;
			return stream;
		});

		let settled = false;
		const pending = POST({
			params: { id: conv._id.toString() },
			locals,
		} as never).then((res) => {
			settled = true;
			return res;
		});

		// The copy's upload stream is opened before the handler can return. An
		// un-awaited pipe returns as soon as that stream exists; waiting here
		// distinguishes "returned early" from "still copying".
		await vi.waitFor(() => {
			expect(releaseFinish.length).toBeGreaterThan(0);
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(settled).toBe(false);

		for (const release of releaseFinish) release();
		const res = await pending;
		expect(res.status).toBe(200);
		const body = (await res.json()) as { shareId: string };
		const copied = await collections.bucket.find({ filename: `${body.shareId}-${suffix}` }).next();
		if (!copied) throw new Error("shared attachment was not copied");
		expect(copied.metadata?.conversation).toBe(body.shareId);

		const downloaded = await new Promise<Buffer>((resolve, reject) => {
			const chunks: Buffer[] = [];
			const download = collections.bucket.openDownloadStream(copied._id);
			download.on("data", (chunk: Buffer) => chunks.push(chunk));
			download.on("error", reject);
			download.on("end", () => resolve(Buffer.concat(chunks)));
		});
		expect(downloaded.equals(bytes)).toBe(true);
	});
});
