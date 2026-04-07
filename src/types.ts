export interface SandboxConfig {
  // Docker image (built automatically if not present)
  image?: string;
  // Resource limits
  memoryMB?: number;      // default: 2048
  cpus?: number;          // default: 2
  pidsLimit?: number;     // default: 100
  timeoutSeconds?: number; // default: 600 (10 min)
  // Network
  networkMode?: 'none' | 'restricted' | 'host'; // default: restricted
  // Claude Code options
  allowedTools?: string[];  // restrict tools
  maxBudgetUsd?: number;    // cost cap
  // Project
  projectPath: string;      // host path to mount
  readOnly?: boolean;       // mount as read-only (default: false)
}

export interface SandboxResult {
  success: boolean;
  output: string;
  exitCode: number;
  costUsd?: number;
  durationMs: number;
  containerId: string;
  tokens?: { input: number; output: number };
}
