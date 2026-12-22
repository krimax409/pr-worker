import type { RepositoryVisibility } from './policy.ts';
const toolNames = ['read', 'glob', 'grep', 'edit', 'write'] as const;
type Tool = (typeof toolNames)[number];
export type DiagnosticSignal =
  { type: 'step_finish' | 'retry' } | { type: 'tool_use'; name: Tool; failed: boolean };
/** Nothing from model/user text, paths or tool I/O may cross the diagnostics boundary. */
export function diagnosticSignal(event: { type?: unknown; part?: any }): DiagnosticSignal | null {
  if (event.type === 'step_finish' || event.type === 'retry') return { type: event.type };
  if (
    event.type === 'tool_use' &&
    toolNames.includes(event.part?.tool) &&
    ['completed', 'error'].includes(event.part?.state?.status)
  ) {
    return { type: 'tool_use', name: event.part.tool, failed: event.part.state.status === 'error' };
  }
  return null;
}
export const privateDiagnostics = (enabled: boolean, visibility?: RepositoryVisibility) =>
  enabled && visibility === 'private';
export function diagnosticEvents() {
  const started = performance.now(),
    tools: Record<Tool, number> = { read: 0, glob: 0, grep: 0, edit: 0, write: 0 };
  let completedSteps = 0,
    retries = 0,
    toolErrors = 0;
  const inc = (n: number) => Math.min(10000, n + 1);
  return {
    observe(event: DiagnosticSignal) {
      if (event.type === 'step_finish') completedSteps = inc(completedSteps);
      else if (event.type === 'retry') retries = inc(retries);
      else if (event.type === 'tool_use') {
        tools[event.name] = inc(tools[event.name]);
        if (event.failed) toolErrors = inc(toolErrors);
      }
    },
    finish(outcome: 'completed' | 'failed' | 'cancelled') {
      return {
        version: 1,
        outcome,
        tools: { ...tools },
        completedSteps,
        retries,
        toolErrors,
        elapsedMs: Math.round(performance.now() - started),
      };
    },
  };
}
