// examples/dsh-plugins/device-file-reader/host.ts
import { readFile } from "./tauri-node-fs-promises.js";
var name = "device-file-reader";
function apply(ctx) {
  ctx.provide("aiappHost", {
    services: {
      ping: async () => {
        return {
          ok: true,
          plugin: "device-file-reader",
          version: "1.0.0",
          capabilities: ["device-file-read"]
        };
      },
      readSelectedFile: async (input) => {
        const record = input ?? {};
        const target = typeof record.fileRef === "string" && record.fileRef.length > 0 ? record.fileRef : typeof record.path === "string" && record.path.length > 0 ? record.path : typeof record.filePath === "string" && record.filePath.length > 0 ? record.filePath : "";
        if (target.length === 0) {
          throw new Error("readSelectedFile: fileRef is required");
        }
        const content = await readFile(target, "utf8");
        return {
          ok: true,
          fileRef: target,
          content,
          bytes: content.length
        };
      }
    }
  });
}
export {
  apply,
  name
};
