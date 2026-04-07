# sandrun

Run Claude Code in ephemeral Docker sandboxes. One command, full isolation.

## Why

Claude Code runs directly on your machine with full access to your filesystem, network, and processes. One wrong `rm -rf` or malicious MCP server can cause real damage.

sandrun wraps Claude Code in ephemeral Docker containers with:
- Filesystem isolation (only your project directory is mounted)
- Network firewall (only api.anthropic.com allowed)
- Resource limits (memory, CPU, PIDs)
- Cost caps (--budget flag)
- Auto-cleanup (container destroyed after run)

## Install

```bash
npm install -g sandrun
```

Requires Docker running on your machine.

## Usage

```bash
# Run Claude Code in a sandbox
sandrun run "Fix all TypeScript errors"

# With a specific project
sandrun run "Add unit tests" --project ./my-app

# Read-only mode (Claude can't modify your code)
sandrun run "Review this codebase for security issues" --read-only

# Cost cap
sandrun run "Refactor the auth module" --budget 1.00

# Restrict tools
sandrun run "Analyze logs" --tools Read,Grep,Glob

# No network (fully offline, requires pre-cached deps)
sandrun run "Format all files" --network none

# Custom resources
sandrun run "Build and test" --memory 4096 --cpus 4 --timeout 1200
```

## Commands

```bash
sandrun run "prompt" [opts]  # Run in sandbox
sandrun build                # Pre-build the sandbox image
sandrun list                 # Show running sandboxes
sandrun kill <id>            # Kill a sandbox
sandrun cleanup              # Remove stopped sandboxes
```

## Security

| Layer | Default |
|-------|---------|
| Filesystem | Project dir only, writable |
| Network | Firewall: only api.anthropic.com |
| Memory | 2GB limit |
| CPU | 2 cores |
| PIDs | 100 max |
| Timeout | 10 minutes |
| Privileges | Non-root, no-new-privileges, all caps dropped |
| Budget | Unlimited (use --budget to cap) |

## How it works

```
sandrun run "prompt"
  |
  +-> Builds Docker image (first run, cached after)
  +-> Creates ephemeral container
  +-> Mounts project directory at /workspace
  +-> Sets up iptables firewall (restricted mode)
  +-> Runs: claude --dangerously-skip-permissions --bare -p "prompt" --output-format json
  +-> Collects output, parses cost/tokens
  +-> Destroys container
  +-> Returns result
```

## API

```typescript
import { Sandbox } from 'sandrun';

const sandbox = new Sandbox();
await sandbox.ensureImage();

const result = await sandbox.run("Fix the bug in auth.ts", {
  projectPath: "/path/to/project",
  memoryMB: 2048,
  cpus: 2,
  timeoutSeconds: 300,
  maxBudgetUsd: 0.50,
  networkMode: 'restricted',
});

console.log(result.output);
console.log(result.costUsd);
```

## License

MIT
