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
    '若该 Mod 已在桌面打开，从第一次查询起就加 --context desktop，沿用已保存内容和引用顺序。单次任务也可使用 CLI。',
    '先查询，再用 change_plan 生成提案。保留 planId 和原始 operations，列出受影响文件和具体差异。',
    '经我确认并授权后，在相同项目和来源下用 --access apply 启动新进程，将两项一起交给 change_apply。额外权限须单独确认。',
    '等到写入结果返回再关闭连接。用 change_verify 核对提案中的 files 并回读改动。遇到冲突或结果不明确时，先核对文件并报告，避免重复写入。',
    '写入中断或收到 recovery.pending 时，先用 recovery_status 逐页核对并报告。仅在我明确批准后，用 --access apply 调用 recovery_acknowledge，保留现有文件并恢复写入权限。',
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
