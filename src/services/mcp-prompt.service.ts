import { invokeCommand } from '@/shared/runtime/command.runtime';

/** Only the browser preview lacks a desktop executable. Native lookup errors propagate. */
export function queryMcpExecutable(): Promise<string | null> {
  return invokeCommand('query_mcp_executable');
}
