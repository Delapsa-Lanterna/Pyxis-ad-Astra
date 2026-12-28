import { describe, expect, it } from 'vitest';
import {
  AppError,
  errorDiagnosticOf,
  extractFileReferenceFromError,
  fileReferenceLocationSuffix,
  formatError,
  withCause,
  warningNotice,
} from './errors';

const diagnostic = {
  code: 'parse.json_syntax',
  message: 'Raw parser detail',
  location: { path: 'D:/mods/demo/demo.skin', line: 5, column: 44 },
};

describe('error diagnostic projections', () => {
  it.each([
    ['log.dir_inside_mod', '日志目录不能位于某个 Mod 内部'],
    ['log.dir_inside_workspace', '日志目录不能位于已保存工作区的根目录内'],
  ])('keeps log-directory copy and physical location for %s', (code, copy) => {
    const error = {
      code: code!,
      message: 'Raw directory boundary detail',
      location: { path: 'D:/fixture/logs', line: null, column: null },
    };
    expect(formatError(error)).toBe(copy);
    expect(errorDiagnosticOf(error)).toEqual(error);
    expect(extractFileReferenceFromError(error)).toMatchObject({ path: error.location.path, message: copy });
  });
  it.each([
    ['java_analysis.jar_list', 'Mod jars must be an array', /mod_info\.json.*jars.*数组/],
    ['java_analysis.jar_path', 'Mod jar must be a path', /jars.*路径/],
    ['java_analysis.reference_required', 'Supplemental Mod inputs require a published reference', /Mod.*可引用/],
    ['java_analysis.java_version', 'Java 17 or newer is required: version 8', /Java 17.*java\.exe/],
    ['java_analysis.in_use', 'Stop Java analysis before changing dependencies', /停止全部分析/],
    ['java_project.wrapper_url', 'Wrapper distributionUrl is missing', /gradle-wrapper\.properties.*distributionUrl/],
    ['java_project.java_mismatch', 'Gradle used a different Java home', /Gradle.*Java.*设置/],
  ] as const)('keeps %s details for diagnosis and explains the required action', (code, message, hint) => {
    const raw = { code, message, location: { path: 'M:/source', line: null, column: null } };
    const error = new AppError(message, { command: 'java_project', cause: raw });
    expect(formatError(error)).toMatch(hint);
    expect(formatError(error)).not.toContain(message);
    expect(errorDiagnosticOf(error)).toEqual(raw);
  });
  it('omits a duplicate raw reason when a file action wraps its own diagnostic', () => {
    const cause = { ...diagnostic, code: 'io.unexpected', message: 'Read file: Access denied' };
    const wrapped = new AppError(cause.message, { cause });
    expect(formatError(wrapped, '读取失败')).toBe('读取失败：访问文件时出错');
    expect(errorDiagnosticOf(wrapped)).toEqual(cause);
    expect(formatError(new AppError('未能读取武器表', { cause: wrapped }))).toBe('未能读取武器表：访问文件时出错');
  });
  it('keeps the completed disk handoff and its diagnostic through the command boundary', () => {
    const blocked = { ...diagnostic, committedStage: 'history' };
    const error = new AppError('保存失败', { command: 'submit_project_save', cause: blocked });
    expect(errorDiagnosticOf(error)).toEqual(blocked);
    expect(formatError(error)).toMatch(/文件已更改.*撤销记录.*JSON 语法错误/);
    const abandoned = formatError({ ...blocked, code: 'write.recovery_abandoned' });
    expect(abandoned).toMatch(/文件已更改.*停止/);
    expect(abandoned).not.toContain('重试');
    expect(formatError({ ...blocked, committedStage: '__proto__' })).toBe('JSON 语法错误');
  });
  it.each(['constructor', '__proto__', 'toString'])('keeps an unmapped code %s as its raw diagnostic', (code) => {
    expect(formatError({ code, message: 'Raw unknown detail', location: null })).toBe('Raw unknown detail');
  });
  it('keeps the stable code, raw context chain and structured location through wrappers', () => {
    const error = withCause('保存失败', withCause('写盘失败', diagnostic, 'write'), 'save');
    expect(errorDiagnosticOf(error)).toEqual({
      ...diagnostic,
      message: 'Raw parser detail',
    });
    expect(formatError(error)).toBe('保存失败：写盘失败：JSON 语法错误');
    expect(extractFileReferenceFromError(error)).toMatchObject({ path: diagnostic.location.path, line: 5, column: 44 });
  });

  it('keeps own frontend code separate from action identity', () => {
    const error = new AppError('Session content pending', { action: 'query-session', code: 'session.content_pending' });
    expect(errorDiagnosticOf(error).code).toBe('session.content_pending');
    expect(formatError(error)).toContain('项目内容尚未更新');
    expect(formatError(error)).not.toContain('已保存');
  });

  it('uses the structured location independently of mapped copy and file extension', () => {
    expect(extractFileReferenceFromError(diagnostic)).toEqual({
      path: 'D:/mods/demo/demo.skin',
      line: 5,
      column: 44,
      message: 'JSON 语法错误',
    });
  });

  it('represents parser position before a file owner binds the path', () => {
    expect(errorDiagnosticOf({ ...diagnostic, location: { path: null, line: 7, column: 9 } }).location).toEqual({
      path: null,
      line: 7,
      column: 9,
    });
    expect(extractFileReferenceFromError({ ...diagnostic, location: { path: null, line: 7, column: 9 } })).toBeNull();
  });

  it('keeps warning user copy separate from raw diagnostics', () => {
    expect(warningNotice('ID 已存在', 'config.entity_exists', 'ID exists: demo')).toEqual({
      userMessage: 'ID 已存在',
      diagnostic: { code: 'config.entity_exists', message: 'ID exists: demo', location: null },
    });
  });

  it('formats line and column display', () => {
    expect(fileReferenceLocationSuffix(5, 44)).toBe('第 5 行，第 44 列');
    expect(fileReferenceLocationSuffix(9)).toBe('第 9 行');
  });
});
