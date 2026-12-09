// claw 子邮箱上游打桩：替换 @clawemail/node-sdk AjaxTransport 的实例方法，
// 让 ext 读信/附件/发信走确定性 fixture（不出网、不需要真实 api key）。
import "./env.mjs";
import { Readable } from "node:stream";

const { getMailClient, resetMailClients } = await import("../../src/server/claw-mail.ts");

export { resetMailClients };

export function stubClawTransport(email, handlers) {
  const client = getMailClient(email);
  const transport = client.transport;
  if (!transport) throw new Error("claw sdk transport is missing (sdk layout changed?)");
  transport.listMessages = async (options) => handlers.listMessages(options);
  transport.readMessage = async (options) => handlers.readMessage(options);
  transport.getAttachmentStream = async (id, part) => handlers.getAttachmentStream(id, part);
  transport.sendMessage = async (message) => handlers.sendMessage(message);
  transport.moveMessages = async () => undefined;
  return { client, transport };
}

export function streamOf(bytes) {
  return Readable.from([Buffer.from(bytes)]);
}
