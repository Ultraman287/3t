/** A picture that goes with a message: uploaded first, then named in the message. T3 forgets an upload that no message names. */
import type { AttachmentCreateUploadUrlInput, AttachmentCreateUploadUrlResult } from "@t3tools/contracts/assets";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Sent, Step } from "../acts.ts";
import { kindOf } from "../image.ts";

/** T3's own limit for a picture. */
export const PICTURE_BYTES = 10 * 1024 * 1024;
const UPLOAD_MS = 60_000;

export interface Upload {
  /** Asks T3 for an address that takes these bytes once. It is a credential, and is never logged. */
  grant(input: AttachmentCreateUploadUrlInput): Promise<AttachmentCreateUploadUrlResult>;
  /** The whole address, or null when it is not on this machine. */
  whole(relative: string): string | null;
  fetch: typeof globalThis.fetch;
}

const no = (text: string): Sent => ({ is: "refused", reason: "other", text: `Not sent: ${text}` });

/** Sends the file and writes it into the messages of `rest`. Repeating it uploads anew, which leaves nothing in the thread. */
export async function sendPicture(step: Step, rest: readonly Step[], to: Upload): Promise<Sent> {
  const data = await readPicture((JSON.parse(step.body) as { path: string }).path).catch(() => null);
  if (data === null) return no("the picture is not there any more");
  if (data.length > PICTURE_BYTES) return no("the picture is too large");
  const kind = kindOf(data, false);
  if (kind === null || kind.mime === "text/html") return no("this is not a picture");
  const about = { name: `headset.${kind.extension}`, mimeType: kind.mime, sizeBytes: data.length };
  const granted = await to.grant({ type: "image", ...about });
  const url = to.whole(granted.relativeUrl);
  if (url === null) return no("T3 gave a wrong address for the picture");
  const response = await to.fetch(url, { method: "POST", body: new Uint8Array(data), headers: { "content-type": kind.mime }, redirect: "error", signal: AbortSignal.timeout(UPLOAD_MS) });
  await response.body?.cancel();
  if (response.status >= 500) return { is: "vague", text: "T3 could not take the picture" };
  if (!response.ok) return no("T3 did not take the picture");
  return { is: "ok", rest: rest.map((s) => withPicture(s, { type: "image", id: granted.attachmentId, ...about })) };
}

function withPicture(step: Step, attachment: object): Step {
  const body = JSON.parse(step.body) as { type?: string };
  return body.type === "message.dispatch" ? { ...step, body: JSON.stringify({ ...body, attachments: [attachment] }) } : step;
}

/** One byte more than allowed is enough to know. A link is not followed. */
async function readPicture(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("not a file");
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of file.createReadStream({ end: PICTURE_BYTES, autoClose: false })) {
      parts.push(part as Buffer);
      size += (part as Buffer).length;
    }
    return Buffer.concat(parts, size);
  } finally {
    await file.close();
  }
}
