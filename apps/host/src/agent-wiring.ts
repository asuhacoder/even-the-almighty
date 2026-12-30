import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createAcpClient, createAskService, type AcpClient } from './acp-client.ts';
import { createChatLoop } from './chat-loop.ts';
import { agentCommand, type LoadedHome } from './config.ts';
import { createMcpHandler } from './mcp-server.ts';
import type { HostRuntime, RuntimeExtensions } from './runtime-types.ts';

export function agentExtensions(home: LoadedHome, command: readonly string[] = agentCommand(home.config.agent)): RuntimeExtensions {
  const { agent } = home.config;
  const env = { ...(agent.env ?? {}) };
  let client: AcpClient | null = null;
  const chatClient = (runtime: HostRuntime): AcpClient => {
    if (client) return client;
    const endpoint = runtime.mcpEndpoint();
    client = createAcpClient({
      command,
      cwd: runtime.userlandDir,
      env,
      mcpServers: endpoint ? [{ type: 'http', name: 'almighty', url: endpoint.url, headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }] }] : [],
      permission: 'allow',
      sessionFile: home.paths.acpSession,
      idleShutdownSec: agent.idleShutdownSec,
      turnTimeoutSec: agent.turnTimeoutSec,
    });
    return client;
  };
  return {
    chat(runtime) {
      const loop = createChatLoop({
        runtime,
        agent: {
          prompt: (text, opts) => chatClient(runtime).prompt(text, opts),
          cancel: () => client?.cancel() ?? Promise.resolve(),
          reset: () => client?.reset() ?? Promise.resolve(),
        },
      });
      return {
        handle: (msg) => loop.handle(msg),
        micChunk: (pcm) => loop.micChunk(pcm),
        startFromSystem: (source) => loop.startFromSystem(source),
        get active() {
          return loop.active;
        },
        async dispose() {
          await loop.dispose();
          await client?.close();
          client = null;
        },
      };
    },
    ask(runtime) {
      const cwd = join(home.paths.state, 'ask');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      return createAskService({ command, cwd, userlandDir: runtime.userlandDir, env, idleShutdownSec: agent.idleShutdownSec, turnTimeoutSec: agent.turnTimeoutSec });
    },
    mcp: (runtime, token) => createMcpHandler(runtime, token),
  };
}
