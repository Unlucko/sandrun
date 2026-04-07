import Docker from 'dockerode';
import { SandboxConfig, SandboxResult } from './types.js';

const DEFAULT_IMAGE = 'sandrun-claude:latest';

const DOCKERFILE = `
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \\
    git curl ca-certificates iptables iproute2 ipset sudo \\
    && rm -rf /var/lib/apt/lists/* \\
    && npm install -g @anthropic-ai/claude-code@latest
RUN useradd -m -s /bin/bash sandbox \\
    && echo "sandbox ALL=(root) NOPASSWD: /usr/sbin/iptables, /usr/sbin/ipset, /usr/sbin/ip6tables" > /etc/sudoers.d/sandbox
COPY firewall.sh /usr/local/bin/firewall.sh
RUN chmod +x /usr/local/bin/firewall.sh
USER sandbox
WORKDIR /workspace
`;

const FIREWALL_SCRIPT = `#!/bin/bash
set -e

# Create ipset for allowed domains
sudo ipset create allowed_hosts hash:ip 2>/dev/null || true
sudo ipset flush allowed_hosts

# Resolve and add allowed hosts
for host in api.anthropic.com sentry.io statsig.anthropic.com; do
  for ip in $(dig +short $host 2>/dev/null || true); do
    sudo ipset add allowed_hosts "$ip" 2>/dev/null || true
  done
done

# Setup iptables
sudo iptables -F OUTPUT 2>/dev/null || true
sudo iptables -A OUTPUT -o lo -j ACCEPT
sudo iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
sudo iptables -A OUTPUT -p udp --dport 53 -j ACCEPT
sudo iptables -A OUTPUT -m set --match-set allowed_hosts dst -j ACCEPT
sudo iptables -A OUTPUT -p tcp --dport 443 -m set --match-set allowed_hosts dst -j ACCEPT
sudo iptables -A OUTPUT -j REJECT --reject-with icmp-port-unreachable
`;

export class Sandbox {
  private docker: Docker;

  constructor() {
    this.docker = new Docker({ socketPath: '/var/run/docker.sock' });
  }

  async ensureImage(): Promise<void> {
    try {
      await this.docker.getImage(DEFAULT_IMAGE).inspect();
      return; // Image exists
    } catch {
      // Need to build
    }

    process.stderr.write('[sandrun] Building sandbox image (first run only)...\n');

    // Create a tar stream with Dockerfile and firewall script
    const { pack } = await import('tar-stream');
    const tar = pack();

    tar.entry({ name: 'Dockerfile' }, DOCKERFILE);
    tar.entry({ name: 'firewall.sh' }, FIREWALL_SCRIPT);
    tar.finalize();

    const stream = await this.docker.buildImage(tar as any, {
      t: DEFAULT_IMAGE,
      nocache: false,
    });

    // Wait for build to complete
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(stream, (err: any) => {
        if (err) reject(err);
        else resolve();
      }, (event: any) => {
        if (event.stream && event.stream.trim()) {
          process.stderr.write(`[sandrun] ${event.stream}`);
        }
      });
    });

    process.stderr.write('[sandrun] Image built successfully.\n');
  }

  async run(prompt: string, config: SandboxConfig): Promise<SandboxResult> {
    const image = config.image || DEFAULT_IMAGE;
    const startTime = Date.now();

    // Build claude command
    const cmd = ['claude', '--dangerously-skip-permissions', '--bare', '-p', prompt, '--output-format', 'json'];

    if (config.allowedTools && config.allowedTools.length > 0) {
      cmd.push('--allowedTools', config.allowedTools.join(','));
    }
    if (config.maxBudgetUsd) {
      cmd.push('--max-budget-usd', config.maxBudgetUsd.toString());
    }

    // Environment
    const env: string[] = [];
    if (process.env.ANTHROPIC_API_KEY) {
      env.push(`ANTHROPIC_API_KEY=${process.env.ANTHROPIC_API_KEY}`);
    }
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      env.push(`CLAUDE_CODE_OAUTH_TOKEN=${process.env.CLAUDE_CODE_OAUTH_TOKEN}`);
    }

    // Container config
    const networkMode = config.networkMode === 'none' ? 'none' :
                        config.networkMode === 'host' ? 'host' : 'bridge';

    const containerConfig: Docker.ContainerCreateOptions = {
      Image: image,
      Cmd: cmd,
      Env: env,
      WorkingDir: '/workspace',
      HostConfig: {
        Binds: [`${config.projectPath}:/workspace:${config.readOnly ? 'ro' : 'rw'}`],
        Memory: (config.memoryMB || 2048) * 1024 * 1024,
        NanoCpus: (config.cpus || 2) * 1_000_000_000,
        PidsLimit: config.pidsLimit || 100,
        NetworkMode: networkMode,
        SecurityOpt: ['no-new-privileges'],
        CapDrop: ['ALL'],
        // Need NET_ADMIN for firewall in restricted mode
        ...(config.networkMode !== 'none' && config.networkMode !== 'host' ? {
          CapAdd: ['NET_ADMIN', 'NET_RAW'],
        } : {}),
      },
    };

    const container = await this.docker.createContainer(containerConfig);
    const containerId = container.id.slice(0, 12);

    try {
      // If restricted network, setup firewall before running claude
      if (config.networkMode === 'restricted' || !config.networkMode) {
        // Override the command to run firewall first, then claude
        await container.remove();

        const shellCmd = ['/bin/bash', '-c',
          `/usr/local/bin/firewall.sh 2>/dev/null; ${cmd.map(c => `'${c.replace(/'/g, "'\\''")}'`).join(' ')}`
        ];

        const restrictedConfig = { ...containerConfig, Cmd: shellCmd };
        restrictedConfig.HostConfig!.CapAdd = ['NET_ADMIN', 'NET_RAW'];

        const restrictedContainer = await this.docker.createContainer(restrictedConfig);
        return await this.executeContainer(restrictedContainer, config, startTime);
      }

      return await this.executeContainer(container, config, startTime);
    } catch (err: any) {
      return {
        success: false,
        output: `Sandbox error: ${err.message}`,
        exitCode: 1,
        durationMs: Date.now() - startTime,
        containerId,
      };
    }
  }

  private async executeContainer(container: Docker.Container, config: SandboxConfig, startTime: number): Promise<SandboxResult> {
    const containerId = container.id.slice(0, 12);
    const timeout = (config.timeoutSeconds || 600) * 1000;

    await container.start();

    // Collect output
    const logStream = await container.logs({ follow: true, stdout: true, stderr: true });

    let stdout = '';
    let stderr = '';

    logStream.on('data', (chunk: Buffer) => {
      // Docker multiplexes stdout/stderr with a header
      // Header: 8 bytes [stream_type(1), 0, 0, 0, size(4)]
      let offset = 0;
      while (offset < chunk.length) {
        if (offset + 8 > chunk.length) {
          // Incomplete header, treat as raw
          stdout += chunk.slice(offset).toString('utf-8');
          break;
        }
        const streamType = chunk[offset];
        const size = chunk.readUInt32BE(offset + 4);
        offset += 8;

        if (offset + size > chunk.length) {
          stdout += chunk.slice(offset).toString('utf-8');
          break;
        }

        const payload = chunk.slice(offset, offset + size).toString('utf-8');
        if (streamType === 1) stdout += payload;
        else stderr += payload;
        offset += size;
      }
    });

    // Wait with timeout
    const waitPromise = container.wait();
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Container timeout')), timeout);
    });

    let exitCode = 1;
    try {
      const result = await Promise.race([waitPromise, timeoutPromise]);
      exitCode = (result as any).StatusCode || 0;
    } catch (err: any) {
      if (err.message === 'Container timeout') {
        stderr += '\n[sandrun] Container killed: timeout exceeded';
        try { await container.kill(); } catch {}
      }
    }

    // Cleanup
    try { await container.remove({ force: true }); } catch {}

    const durationMs = Date.now() - startTime;

    // Try to parse Claude's JSON output
    let costUsd: number | undefined;
    let tokens: { input: number; output: number } | undefined;
    let output = stdout.trim();

    try {
      const parsed = JSON.parse(output);
      if (parsed.cost_usd) costUsd = parsed.cost_usd;
      if (parsed.usage) tokens = { input: parsed.usage.input_tokens, output: parsed.usage.output_tokens };
      if (parsed.result) output = parsed.result;
    } catch {
      // Not JSON, use raw output
    }

    return {
      success: exitCode === 0,
      output,
      exitCode,
      costUsd,
      durationMs,
      containerId,
      tokens,
    };
  }

  // List running sandbox containers
  async list(): Promise<any[]> {
    const containers = await this.docker.listContainers({
      filters: { ancestor: [DEFAULT_IMAGE] },
    });
    return containers.map(c => ({
      id: c.Id.slice(0, 12),
      state: c.State,
      status: c.Status,
      created: new Date(c.Created * 1000).toISOString(),
    }));
  }

  // Kill a running sandbox
  async kill(containerId: string): Promise<void> {
    const container = this.docker.getContainer(containerId);
    await container.kill();
    await container.remove({ force: true });
  }

  // Cleanup all stopped sandbox containers
  async cleanup(): Promise<number> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { ancestor: [DEFAULT_IMAGE], status: ['exited', 'dead'] },
    });
    for (const c of containers) {
      await this.docker.getContainer(c.Id).remove({ force: true });
    }
    return containers.length;
  }
}
