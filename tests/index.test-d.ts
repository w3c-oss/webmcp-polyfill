import "../dist/auto.js";

if (window.toolManager) {
  const manager: WebMCP.ToolManager = window.toolManager;
  const source: WebMCP.ToolSource = new ToolSource(window, {
    fromOrigins: ["https://tools.example"],
    signal: new AbortController().signal,
  });
  source.onchange = (event) => void event.type;
  // @ts-expect-error The source window is required.
  new ToolSource();

  await manager.registerTool({
    name: "greet",
    naturalLanguageProperties: {
      description: "Greet someone",
      annotations: { effectHint: "none", outputTrustHint: "trusted", audienceHint: "user" },
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          profile: {
            type: "object",
            properties: { age: { type: "number" }, nickname: { type: "string" } },
            required: ["age"],
          },
        },
        required: ["name", "profile"],
      },
      outputSchema: {
        type: "object",
        properties: { greeting: { type: "string" } },
        required: ["greeting"],
      },
    },
    execute(input, { signal }) {
      const name: string = input.name;
      const age: number = input.profile.age;
      const nickname: string | undefined = input.profile.nickname;
      const aborted: boolean = signal.aborted;
      // @ts-expect-error The schema infers name as a string.
      const invalid: number = input.name;
      // @ts-expect-error An optional schema property is not always present.
      const requiredNickname: string = input.profile.nickname;
      void [age, nickname, aborted, invalid, requiredNickname];
      return { greeting: `Hello ${name}` };
    },
    exposedToOrigins: ["https://agent.example"],
    composedUnderAncestorOrigins: ["*"],
  });
  // A tool without natural language properties has no schemas to infer from.
  manager.registerTool({ name: "plain", execute: (input: Record<string, unknown>) => input });
  // @ts-expect-error The description belongs in naturalLanguageProperties.
  manager.registerTool({ name: "misplaced", description: "Misplaced", execute: () => null });
  manager.registerTool({
    name: "partial",
    // @ts-expect-error naturalLanguageProperties requires outputSchema.
    naturalLanguageProperties: { description: "Partial", inputSchema: {} },
    execute: () => null,
  });
  manager.registerTool({
    name: "hinted",
    naturalLanguageProperties: {
      description: "Hinted",
      inputSchema: {},
      outputSchema: {},
      // @ts-expect-error An effect hint is one of the draft's ToolEffect values.
      annotations: { effectHint: "harmless" },
    },
    execute: () => null,
  });

  const ready: void = manager.waitForToolsUntil(Promise.resolve(42));
  void ready;
  // @ts-expect-error The promise argument is required.
  manager.waitForToolsUntil();

  const tools: readonly WebMCP.Tool[] = source.tools;
  const [tool] = tools;
  if (!tool) {
    throw new Error("The registered tool was not listed");
  }
  const effect: WebMCP.ToolEffect | undefined = tool.annotations?.effectHint;
  const sourceWindow: WindowProxy | null = tool.source;
  const outputSchema: object | null = tool.outputSchema;
  void [effect, sourceWindow, outputSchema];
  // @ts-expect-error Tool attributes are read-only.
  tool.name = "renamed";
  // @ts-expect-error A ToolSource's tools are replaced, never changed in place.
  source.tools.push(tool);

  try {
    const result: unknown = await tool.execute({}, { signal: new AbortController().signal });
    const omitted: unknown = await tool.execute();
    const explicitUndefined: unknown = await tool.execute(undefined);
    void [result, omitted, explicitUndefined];
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      const cause: unknown = error.cause;
      const name: string = error.name;
      void [cause, name];
    }
  }

  // @ts-expect-error The draft accepts objects, not serialized JSON.
  tool.execute("{}");
}
