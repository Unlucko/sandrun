import { Sandbox } from './sandbox.js';
import { resolve } from 'path';

const args = process.argv.slice(2);
const command = args[0];

async function main() {
  const sandbox = new Sandbox();

  if (command === 'run') {
    // Parse args
    const prompt = args[1];
    if (!prompt) {
      console.error('Usage: sandrun run "prompt" [options]');
      console.error('  --project <path>     Project directory (default: .)');
      console.error('  --memory <mb>        Memory limit in MB (default: 2048)');
      console.error('  --cpus <n>           CPU limit (default: 2)');
      console.error('  --timeout <sec>      Timeout in seconds (default: 600)');
      console.error('  --budget <usd>       Max cost in USD');
      console.error('  --tools <list>       Comma-separated allowed tools');
      console.error('  --network <mode>     none|restricted|host (default: restricted)');
      console.error('  --read-only          Mount project as read-only');
      process.exit(1);
    }

    let projectPath = process.cwd();
    let memoryMB = 2048;
    let cpus = 2;
    let timeoutSeconds = 600;
    let maxBudgetUsd: number | undefined;
    let allowedTools: string[] | undefined;
    let networkMode: 'none' | 'restricted' | 'host' = 'restricted';
    let readOnly = false;

    for (let i = 2; i < args.length; i++) {
      switch (args[i]) {
        case '--project': case '-p': projectPath = resolve(args[++i]); break;
        case '--memory': case '-m': memoryMB = parseInt(args[++i]); break;
        case '--cpus': case '-c': cpus = parseInt(args[++i]); break;
        case '--timeout': case '-t': timeoutSeconds = parseInt(args[++i]); break;
        case '--budget': maxBudgetUsd = parseFloat(args[++i]); break;
        case '--tools': allowedTools = args[++i].split(','); break;
        case '--network': case '-n': networkMode = args[++i] as any; break;
        case '--read-only': case '-r': readOnly = true; break;
      }
    }

    // Ensure image exists
    await sandbox.ensureImage();

    console.log(`[sandrun] Running in sandbox...`);
    console.log(`  Project: ${projectPath}`);
    console.log(`  Memory: ${memoryMB}MB | CPUs: ${cpus} | Timeout: ${timeoutSeconds}s`);
    console.log(`  Network: ${networkMode}${readOnly ? ' | Read-only' : ''}`);
    if (maxBudgetUsd) console.log(`  Budget: $${maxBudgetUsd}`);
    console.log('');

    const result = await sandbox.run(prompt, {
      projectPath,
      memoryMB,
      cpus,
      timeoutSeconds,
      maxBudgetUsd,
      allowedTools,
      networkMode,
      readOnly,
    });

    if (result.success) {
      console.log(result.output);
    } else {
      console.error(`[sandrun] Failed (exit code ${result.exitCode})`);
      console.error(result.output);
    }

    console.log(`\n[sandrun] Done in ${(result.durationMs / 1000).toFixed(1)}s | Container: ${result.containerId}`);
    if (result.costUsd) console.log(`  Cost: $${result.costUsd.toFixed(4)}`);
    if (result.tokens) console.log(`  Tokens: ${result.tokens.input} in / ${result.tokens.output} out`);

    process.exit(result.exitCode);

  } else if (command === 'build') {
    await sandbox.ensureImage();
    console.log('Sandbox image ready.');

  } else if (command === 'list' || command === 'ls') {
    const containers = await sandbox.list();
    if (containers.length === 0) {
      console.log('No running sandboxes.');
    } else {
      for (const c of containers) {
        console.log(`${c.id}  ${c.state}  ${c.status}  ${c.created}`);
      }
    }

  } else if (command === 'kill') {
    const id = args[1];
    if (!id) { console.error('Usage: sandrun kill <container-id>'); process.exit(1); }
    await sandbox.kill(id);
    console.log(`Killed: ${id}`);

  } else if (command === 'cleanup') {
    const count = await sandbox.cleanup();
    console.log(`Cleaned up ${count} stopped sandbox(es).`);

  } else {
    console.log(`sandrun - Run Claude Code in ephemeral Docker sandboxes

USAGE:
  sandrun run "prompt" [options]    Run Claude Code in a sandbox
  sandrun build                     Build the sandbox Docker image
  sandrun list                      List running sandboxes
  sandrun kill <id>                 Kill a running sandbox
  sandrun cleanup                   Remove stopped sandboxes

OPTIONS:
  --project, -p <path>    Project directory to mount (default: .)
  --memory, -m <mb>       Memory limit (default: 2048)
  --cpus, -c <n>          CPU limit (default: 2)
  --timeout, -t <sec>     Timeout (default: 600)
  --budget <usd>          Max API cost
  --tools <list>          Allowed tools (comma-separated)
  --network, -n <mode>    none|restricted|host (default: restricted)
  --read-only, -r         Mount project read-only

EXAMPLES:
  sandrun run "Fix all TypeScript errors"
  sandrun run "Add tests for utils.ts" --budget 0.50 --read-only
  sandrun run "Refactor auth module" -p ./backend --tools Bash,Read,Edit
`);
  }
}

main().catch(err => {
  console.error(`[sandrun] Error: ${err.message}`);
  process.exit(1);
});
