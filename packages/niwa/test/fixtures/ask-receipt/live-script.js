export default workflow({ uses: ["session.start.fake-harness", "session.ask", "session.end", "box.plain"], output: z.json() }, async () => {
  return await ask({ harness: "fake-harness", box: false }, 'Use the Bash tool to run sleep 8, then answer with JSON {"answer":"ok"}.');
});
