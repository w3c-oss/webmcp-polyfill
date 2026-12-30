import "../dist/auto.js";

if (document.modelContext && window.toolManager) {
  const context: WebMCP.ModelContext = document.modelContext;
  const manager: WebMCP.ToolManager = window.toolManager;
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

  const [tool] = await context.getTools();
  if (!tool) {
    throw new Error("The registered tool was not discovered");
  }
  const effect: WebMCP.ToolEffect | undefined = tool.annotations?.effectHint;
  void effect;
  const source: WindowProxy | null = tool.source;
  const outputSchema: object | null = tool.outputSchema;
  void source;
  void outputSchema;
  // @ts-expect-error Tool attributes are read-only.
  tool.name = "renamed";
  const result: string = await tool.execute({}, { signal: new AbortController().signal });
  void result;
  const omitted: string = await tool.execute();
  const explicitUndefined: string = await tool.execute(undefined, {
    signal: new AbortController().signal,
  });
  void omitted;
  void explicitUndefined;

  // @ts-expect-error The current draft accepts objects, not serialized JSON.
  tool.execute("{}");
}
