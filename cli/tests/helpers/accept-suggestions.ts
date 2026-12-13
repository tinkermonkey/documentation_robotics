/**
 * A test agent that accepts every suggestion on the cards of a run, as the agent's own decision
 * (`decide` with `as: "suggestion"` over every symbol): Tier 0, the node mapping and Tier 1 only suggest (#1492), so a
 * test of what a decision stages (matching, naming, relationships, origins) has the agent decide.
 * Its calls ask for the whole report (detail: "full"): a call that decides answers compactly by default (#1650), and these tests read the cards left.
 * A call that already decides, pages, lists, previews or records rejections is passed on as it is.
 */
type Handler = (args: Record<string, unknown>, context?: unknown) => Promise<unknown>;

export function acceptingAgent<H extends Handler>(handler: H): H {
  return (async (args: Record<string, unknown>, context?: unknown) => {
    const readsOnly = ["page", "list", "view", "decide", "reject", "clearRejected", "file", "preview"].some((k) => args[k] !== undefined);
    if (readsOnly || args.acceptSuggestions === false) return handler(args, context);
    // The test agent reads no cards before it accepts, so what it accepts is confirmed (#1941).
    return handler({ ...args, detail: args.detail ?? "full", confirm: true, decide: [{ name: "suggestion", where: { symbol: "^" }, as: "suggestion", reason: "the test agent accepts every suggestion" }] }, context);
  }) as H;
}
