const manager = window.toolManager;
const countOutput = document.getElementById("count");
const registrationStatus = document.getElementById("status");
const executionResult = document.getElementById("result");
const amountInput = document.getElementById("amount");
if (
  !manager ||
  !countOutput ||
  !registrationStatus ||
  !executionResult ||
  !(amountInput instanceof HTMLInputElement)
) {
  throw new Error("The counter fixture requires WebMCP and its form elements");
}

/** @type {AbortController | undefined} */
let registration;
let count = 0;
const tools = new ToolSource(window);

const register = async () => {
  if (registration && !registration.signal.aborted) {
    return;
  }
  registration = new AbortController();
  await manager.registerTool({
    name: "increment",
    naturalLanguageProperties: {
      description: "Increment the visible counter",
      inputSchema: {
        type: "object",
        properties: { amount: { type: "number" } },
        required: ["amount"],
      },
      outputSchema: {
        type: "object",
        properties: { count: { type: "number" } },
        required: ["count"],
      },
    },
    execute({ amount }) {
      if (!Number.isFinite(amount) || amount < 0) {
        throw new TypeError("Expected a nonnegative amount");
      }
      count += amount;
      countOutput.textContent = String(count);
      return { count };
    },
    signal: registration.signal,
  });
  registrationStatus.textContent = "registered";
};

document.getElementById("register")?.addEventListener("click", register);
document.getElementById("unregister")?.addEventListener("click", () => {
  registration?.abort();
  registrationStatus.textContent = "unregistered";
});
document.getElementById("execute")?.addEventListener("click", async () => {
  try {
    const [tool] = tools.tools;
    if (!tool) {
      throw new Error("The counter tool is not registered");
    }
    const amount = Number(amountInput.value);
    executionResult.textContent = JSON.stringify(await tool.execute({ amount }));
  } catch (error) {
    executionResult.textContent = error instanceof Error ? error.name : String(error);
  }
});

await register();
