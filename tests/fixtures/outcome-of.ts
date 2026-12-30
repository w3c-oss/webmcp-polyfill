declare global {
  /**
   * How `action` ends: "resolved" if it returns or its promise is fulfilled, or else the name of
   * the error it throws or rejects with. A thrown value without a name is returned as it is.
   */
  var outcomeOf: (action: () => unknown) => Promise<unknown>;
}

/** An init script that defines outcomeOf() in a document. */
export function defineOutcomeOf(): void {
  globalThis.outcomeOf = async (action) => {
    try {
      await action();
      return "resolved";
    } catch (error) {
      return Reflect.get(Object(error), "name") ?? error;
    }
  };
}
