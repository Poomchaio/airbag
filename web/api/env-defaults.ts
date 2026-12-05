// Imported first by api/demo.ts, so it runs before the agent's config.ts reads process.env:
// the function's filesystem is read-only except /tmp (agent reasoning files + local log mirror).
process.env.DATA_DIR ??= "/tmp/airbag";
