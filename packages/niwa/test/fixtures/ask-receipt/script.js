// One question to a session of the fake harness, as the incident's run asked one of Claude Code.
export default workflow({ uses: ["session.start.fake-harness", "session.ask", "session.end", "box.plain"], output: z.json() }, async () => {
  return await ask({ harness: "fake-harness", box: false }, "Study the core.");
});
