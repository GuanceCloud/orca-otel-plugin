# Working on the Orca plugin

- Keep code comments, documentation and CLI output in English.
- Restrict telemetry to public Orca orchestration events. Do not read provider transcripts, titles, messages, provider logs, credentials or host private databases. Treat the event sessionId as a resume identifier. Never infer a role or parent from a name or timing.
- Use synthetic inputs and a loopback receiver. Start tests with an empty environment, disposable HOME, XDG and agent paths, and no real profiles. Do not approve access or alter plugins on a personal host.
- Use Node 24 and the matching Orca CLI. Run the checks in README.md. Confirm the release archive excludes development dependencies and local state. Inspect the extracted plugin with Orca.
- Keep install.sh and install-release.sh equivalent apart from the default OSS endpoint. Preserve explicit approval and --no-config. Keep private configuration outside host-managed code.
