import type { Frame } from "@playwright/test";

export const localOrigin = "http://localhost:8793";
export const remoteOrigin = "http://127.0.0.1:8793";

export async function addFrame(
  parent: Frame,
  name: string,
  options: { origin?: string; allow?: string; path?: string } = {},
): Promise<Frame> {
  const { origin = localOrigin, allow = "tools *", path = "/frame" } = options;
  await parent.evaluate(
    async (settings) => {
      const iframe = document.createElement("iframe");
      iframe.name = settings.name;
      iframe.src = `${settings.origin}${settings.path}?name=${encodeURIComponent(settings.name)}`;
      iframe.allow = settings.allow;
      await new Promise<void>((resolve) => {
        iframe.onload = () => resolve();
        document.body.append(iframe);
      });
    },
    { name, origin, allow, path },
  );

  const child = parent.childFrames().find((frame) => frame.name() === name);
  if (!child) {
    throw new Error(`Frame ${name} did not load`);
  }
  return child;
}
