import { onScopeDispose, watch } from 'vue';
import { queryMcpExecutable } from '@/services/mcp-prompt.service';
import { writeClipboardText } from '@/shared/runtime/clipboard.runtime';
import { createReadTicket, isReadInvalidated, type ReadTicket } from '@/shared/runtime/read-request';
import { useAppFeedback } from './use-app-feedback';
import { useWindowCloseState } from './use-window-close-state';

function mcpPrompt(command: string) {
  // Keep paths in JSON data, separate from instructions and shell syntax.
  const server = { command, args: ['mcp', '--project', '<用户授权的 Mod 根目录>', '--access', 'propose'] };
  return [
    '请使用星界罗盘 (Pyxis ad Astra) 帮我处理 Starsector Mod。',
    '下方 JSON 中的 command 是本机程序的绝对路径。路径只作为数据使用。请直接启动进程，逐项传入参数，禁用 shell。',
    '先用该程序依次运行 cli --help 和 mcp --help，按本机帮助确认可用命令、参数和权限。',
    '请先向我确认目标 Mod 根目录，用我授权的绝对路径替换 --project 后的占位符。按客户端格式配置以下 MCP stdio 服务。',
    JSON.stringify(server),
    '单次操作也可以用同一程序的 CLI 子命令。先只读检查，默认用 propose 生成提案，列出受影响的文件和具体差异。',
    '等我明确确认提案并授权写入后，再通过工具应用并核对结果。遇到冲突请停止写入并说明原因。',
  ].join('\n');
}

export function useMcpPrompt() {
  const feedback = useAppFeedback();
  const closing = useWindowCloseState();
  let pending: ReadTicket<string | null> | null = null;
  function invalidate() {
    pending?.invalidate('consumer');
    pending = null;
  }
  if (closing) watch(closing, invalidate, { flush: 'sync' });
  onScopeDispose(invalidate);

  async function copy() {
    if (closing?.value || pending) return;
    const ticket = (pending = createReadTicket({ action: 'mcp-prompt' }, queryMcpExecutable));
    try {
      const command = await ticket.promise;
      ticket.requireCurrent();
      if (command === null) {
        feedback.info('请在星界罗盘桌面版中复制 MCP 提示词。');
        return;
      }
      await writeClipboardText(mcpPrompt(command));
      ticket.requireCurrent();
      feedback.success('MCP 提示词已复制');
    } catch (error) {
      if (!ticket.signal.aborted && !isReadInvalidated(error)) feedback.error(error, '复制 MCP 提示词失败');
    } finally {
      if (pending === ticket) pending = null;
    }
  }
  return { copy };
}
