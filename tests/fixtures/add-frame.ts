import type { Frame } from "@playwright/test";

export const localOrigin = "http://localhost:8793";
export const remoteOrigin = "http://127.0.0.1:8793";

export async function addFrame(
  parent: Frame,
  name: string,
  options: { origin?: string; path?: string; sandboxed?: boolean } = {},
): Promise<Frame> {
  const { origin = localOrigin, path = "/frame", sandboxed = false } = options;
  await parent.evaluate(
    async (settings) => {
      const iframe = document.createElement("iframe");
      iframe.name = settings.name;
      if (settings.sandboxed) {
        // Without allow-same-origin, the document gets an opaque origin.
        iframe.sandbox.add("allow-scripts");
      }
      iframe.src = `${settings.origin}${settings.path}?name=${encodeURIComponent(settings.name)}`;
      await new Promise<void>((resolve) => {
        iframe.onload = () => resolve();
        document.body.append(iframe);
      });
    },
    { name, origin, path, sandboxed },
  );

  const child = parent.childFrames().find((frame) => frame.name() === name);
  if (!child) {
    throw new Error(`Frame ${name} did not load`);
  }
  return child;
}
