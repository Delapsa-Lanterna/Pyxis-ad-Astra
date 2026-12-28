import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useDeploymentCheck } from './use-deployment-check';
import { NInput } from 'naive-ui/es/input';
import JavaBuildPanel from '@/app/components/java-project/JavaBuildPanel.vue';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import JavaProjectSettings from '@/app/components/java-project/JavaProjectSettings.vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { useJavaProject } from './use-java-project';
import type { JavaDeployState, JavaProjectSnapshot, JavaProjectAction } from '@/shared/types';
const mocks = vi.hoisted(() => ({
  run: vi.fn<(action: JavaProjectAction) => Promise<JavaProjectSnapshot>>(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  inspect: vi.fn(),
  preview: vi.fn(),
  choose: vi.fn(),
}));
vi.mock('@/services/java-project.service', () => ({
  javaProject: mocks.run,
  inspectJavaDeployment: mocks.inspect,
  previewJavaDeployment: mocks.preview,
}));
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({ error: mocks.error, warning: mocks.warning, info: mocks.info, choose: mocks.choose }),
}));
enableAutoUnmount(afterEach);
const result: JavaProjectSnapshot = {
  revision: 1,
  modRoot: 'M:/sample',
  mode: 'gradle',
  settings: { buildMode: 'gradle', sources: null, libraries: [], primaryJar: null, gradle: null, project: null },
  active: false,
  phase: 'succeeded',
  operation: null,
  taskId: null,
  taskMode: 'gradle',
  task: '',
  exitCode: null,
  error: null,
  version: '1',
  sources: [],
  libraries: [],
  gameJars: [],
  artifacts: [],
  tasks: [],
  choices: [],
  selectedProject: null,
  sourceCount: 0,
  missing: [],
  javaPath: null,
  gradle: null,
  gradleError: null,
  target: '17',
  buildFiles: [],
  stale: false,
  configuration: 'configuration',
  configurationError: null,
  primaryJar: null,
  deployTargets: [],
  output: '',
  locations: [],
  logPath: null,
  milliseconds: 0,
  build: null,
};
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  vi.clearAllMocks();
  mocks.run.mockResolvedValue(result);
});
it('explains an unavailable Gradle once and keeps the task output intact when Java differs', async () => {
  const gradleError = { code: 'java_project.gradle_missing', message: 'Select an installed Gradle executable', location: null };
  const error = { code: 'java_project.java_mismatch', message: 'Gradle used a different Java home', location: null };
  const output = 'Gradle 8.3\n/home/test/jdk';
  mocks.run.mockResolvedValue({ ...result, taskId: 'task', task: 'build', phase: 'failed', gradleError, error, output });
  const { value: project } = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await project.ready;
  const panel = mount(JavaBuildPanel, {
    props: { project, visible: true },
    global: { stubs: { ...editorUiStubs, JavaDeployments: true } },
  });
  expect(panel.text()).not.toContain(gradleError.message);
  expect(panel.text().match(/选择.*?Gradle.*?Wrapper/g)).toHaveLength(1);
  expect(panel.text()).not.toContain(error.message);
  expect(panel.get('[aria-label="任务结果"]').text()).toMatch(/Gradle.*Java.*设置/);
  await panel
    .findAll('button')
    .find((button) => button.text() === '查看输出')!
    .trigger('click');
  expect(panel.get('pre').element.textContent).toBe(output);
  expect(project.snapshot.value).toMatchObject({ error, gradleError, output });
});
it('shows the invalid saved primary file, keeps edits local until corrected, and accepts mixed case JARs', async () => {
  const manual: JavaProjectSnapshot = {
    ...result,
    mode: 'manual',
    primaryJar: null,
    settings: { ...result.settings, buildMode: 'manual', primaryJar: 'mod_info.json' },
  };
  mocks.run.mockResolvedValue(manual);
  const { value: project } = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await project.ready;
  const wrapper = mount(JavaProjectSettings, { props: { project }, global: { components: { NInput }, stubs: { NSelect: true } } });
  const input = wrapper.get<HTMLInputElement>('input[aria-label="工程主 JAR"]');
  expect(input.element.value).toBe('mod_info.json');
  expect(wrapper.text()).toContain('.jar');
  await input.setValue('src/Entry.java');
  await input.trigger('keydown', { key: 'Enter' });
  await project.settle();
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read']);
  const primaryJar = 'lib/main.JaR';
  mocks.run.mockResolvedValue({ ...manual, settings: { ...manual.settings, primaryJar }, primaryJar });
  await input.setValue(primaryJar);
  await input.trigger('keydown', { key: 'Enter' });
  await project.settle();
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read', 'save']);
  expect(project.snapshot.value!.settings.primaryJar).toBe(primaryJar);
  expect(wrapper.text()).not.toContain('.jar');
});
it('waits for the confirmed primary jar path before saving with Enter', async () => {
  const manual: JavaProjectSnapshot = { ...result, mode: 'manual', settings: { ...result.settings, buildMode: 'manual' } };
  mocks.run.mockResolvedValue(manual);
  const { value: project } = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await project.ready;
  const wrapper = mount(JavaProjectSettings, { props: { project }, global: { components: { NInput }, stubs: { NSelect: true } } });
  const input = wrapper.get<HTMLInputElement>('input[aria-label="工程主 JAR"]');
  input.element.value = 'jars/样';
  await input.trigger('input');
  await input.trigger('keydown', { key: 'Enter', isComposing: true });
  await flushPromises();
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read']);
  const settings = { ...manual.settings, primaryJar: 'jars/样本.jar' };
  mocks.run.mockResolvedValue({ ...manual, settings, primaryJar: settings.primaryJar });
  input.element.value = settings.primaryJar;
  await input.trigger('input');
  await input.trigger('keydown', { key: 'Enter' });
  await project.settle();
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read', 'save']);
  expect(project.snapshot.value!.settings.primaryJar).toBe(settings.primaryJar);
});
it('serializes automatic settings saves, skips unchanged values and waits on close', async () => {
  let complete!: (snapshot: JavaProjectSnapshot) => void;
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await mounted.value.ready;
  const first = { ...result.settings, sources: ['first'] },
    second = { ...first, sources: ['first', 'second'] };
  mocks.run.mockImplementationOnce(() => new Promise((resolve) => (complete = resolve)));
  const saving = mounted.value.save(first);
  await flushPromises();
  const next = mounted.value.save(second);
  expect(mocks.run).toHaveBeenCalledTimes(2);
  mocks.run.mockResolvedValue({ ...result, settings: second });
  complete({ ...result, settings: first });
  await Promise.all([saving, next, mounted.value.settle()]);
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read', 'save', 'save']);
  const calls = mocks.run.mock.calls.length;
  await mounted.value.save(second);
  expect(mocks.run).toHaveBeenCalledTimes(calls);
});
it('prepares a sync, defaults to offline and hands off only the completed result', async () => {
  const changed = vi.fn(async () => {}),
    prepare = vi.fn(async () => true);
  const mounted = mountSetup(() => useJavaProject({ changed: changed, open: async () => {}, prepare: prepare, deploy: async () => {} }));
  await mounted.value.ready;
  await mounted.value.sync();
  expect(prepare).toHaveBeenCalledOnce();
  expect(mocks.run).toHaveBeenLastCalledWith({ kind: 'sync', online: false });
  expect(changed).toHaveBeenCalledOnce();
  mocks.run.mockResolvedValue({
    ...result,
    phase: 'offlineFailed',
    error: { code: 'java_project.offline', message: 'dependency not cached', location: null },
  });
  await mounted.value.sync();
  expect(mounted.value.outputShown.value).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  mocks.run.mockResolvedValue(result);
  await mounted.value.sync(true);
  expect(mocks.run).toHaveBeenLastCalledWith({ kind: 'sync', online: true });
});
it('retains failed automatic settings for close and accepts their correction', async () => {
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await mounted.value.ready;
  mocks.run.mockRejectedValueOnce(new Error('write failed'));
  expect(await mounted.value.save({ ...result.settings, sources: ['source'] })).toBe(false);
  await expect(mounted.value.settle()).rejects.toThrow('工程设置尚未保存');
  expect(mocks.error).toHaveBeenCalledOnce();
  expect(await mounted.value.save(result.settings)).toBe(true);
  await mounted.value.settle();
});
it('merges repeated input, cancels on settle and preserves a blocked preparation', async () => {
  const changed = vi.fn(async () => {}),
    prepare = vi.fn(async () => false);
  const mounted = mountSetup(() => useJavaProject({ changed: changed, open: async () => {}, prepare: prepare, deploy: async () => {} }));
  await mounted.value.ready;
  await mounted.value.sync();
  expect(mocks.run).toHaveBeenCalledTimes(1);
  prepare.mockResolvedValue(true);
  let finish!: () => void;
  mocks.run.mockImplementation((action) =>
    action.kind === 'sync'
      ? new Promise((resolve) => {
          finish = () => resolve(result);
        })
      : Promise.resolve(result),
  );
  const first = mounted.value.sync(),
    second = mounted.value.sync();
  await flushPromises();
  expect(first).toBe(second);
  expect(mounted.value.executing.value).toBe('sync');
  const settling = mounted.value.settle();
  await flushPromises();
  expect(mocks.run).toHaveBeenLastCalledWith({ kind: 'cancel' });
  finish();
  await settling;
  expect(mounted.value.busy.value).toBe(false);
  expect(mounted.value.executing.value).toBeNull();
});
it('prepares builds and retries the captured task online after an offline failure', async () => {
  const prepare = vi.fn(async () => true),
    changed = vi.fn(async () => {});
  const mounted = mountSetup(() => useJavaProject({ changed: changed, open: async () => {}, prepare: prepare, deploy: async () => {} }));
  await mounted.value.ready;
  mocks.run.mockResolvedValue({
    ...result,
    phase: 'offlineFailed',
    operation: { kind: 'build', tasks: [':library:jar'], arguments: [], online: false },
    error: { code: 'java_project.offline', message: 'No cached version', location: null },
  });
  await mounted.value.build([':library:jar']);
  expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'build' }));
  expect(changed).not.toHaveBeenCalled();
  mocks.run.mockResolvedValue(result);
  await mounted.value.retry();
  expect(mocks.run).toHaveBeenLastCalledWith({
    kind: 'build',
    tasks: [':library:jar'],
    arguments: [],
    online: true,
    configuration: 'configuration',
  });
  expect(changed).toHaveBeenCalledOnce();
});
it('cancellation during save preparation prevents the subsequent build', async () => {
  let finish!: (value: boolean) => void;
  const prepare = () =>
    new Promise<boolean>((resolve) => {
      finish = resolve;
    });
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: prepare, deploy: async () => {} }),
  );
  await mounted.value.ready;
  const building = mounted.value.build();
  await mounted.value.cancel();
  finish(true);
  await building;
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read', 'cancel']);
});
it('waits for confirmed deployment before releasing the window and exposes compiler locations', async () => {
  let finish!: () => void;
  const deploy = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  mocks.preview.mockResolvedValue({
    source: { path: 'M:/output.jar', bytes: 20, fingerprint: 'source' },
    declared: true,
    request: { baseVersions: [{ path: 'M:/sample/jars/main.jar', fingerprint: 'target' }] },
    exists: true,
    targetBytes: 10,
  });
  mocks.choose.mockResolvedValue('deploy');
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: deploy }),
  );
  await mounted.value.ready;
  const task = mounted.value.deploy('artifact', 'jars/main.jar');
  await flushPromises();
  let settled = false;
  const closing = mounted.value.settle().then(() => {
    settled = true;
  });
  await flushPromises();
  expect(settled).toBe(false);
  finish();
  await Promise.all([task, closing]);
  expect(deploy).toHaveBeenCalledOnce();
  mocks.run.mockResolvedValue({
    ...result,
    locations: [
      { path: 'M:/sample/src/Sample.java', line: 3, column: null, message: '' },
      { path: 'M:/sample/build.gradle.kts', line: 7, column: null, message: '' },
    ],
  });
  await mounted.value.read();
  expect([...mounted.value.locations.value.values()]).toEqual([
    { label: 'src/Sample.java', entries: [{ path: 'M:/sample/src/Sample.java', line: 3, column: null, message: '' }] },
    { label: 'build.gradle.kts', entries: [{ path: 'M:/sample/build.gradle.kts', line: 7, column: null, message: '' }] },
  ]);
});

it('cancels an outstanding output confirmation and releases its waiter', async () => {
  mocks.run.mockResolvedValue({ ...result, artifacts: ['M:/sample/jars/sample.jar'], deployTargets: ['jars/sample.jar'] });
  let decide!: (choice: string | null) => void;
  mocks.choose.mockImplementation(
    () =>
      new Promise((resolve) => {
        decide = resolve;
      }),
  );
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await mounted.value.ready;
  const building = mounted.value.build();
  await flushPromises();
  expect(mocks.choose).toHaveBeenCalledOnce();
  expect(mocks.choose.mock.calls[0]![0].title).toMatch(/可能.*覆盖/);
  expect(mocks.choose.mock.calls[0]![0].content).toContain('M:/sample/jars/sample.jar');
  await mounted.value.settle();
  await building;
  decide('build');
  await flushPromises();
  expect(mocks.run.mock.calls.some(([action]) => action.kind === 'build')).toBe(false);
  expect(mounted.value.busy.value).toBe(false);
});
it('follows a running snapshot from outside the window until the selected task can be started', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const active: JavaProjectSnapshot = {
      ...result,
      active: true,
      taskId: 'external',
      phase: 'running',
      gradle: { source: 'system', path: 'gradle.bat' },
    };
    mocks.run.mockResolvedValue(active);
    const { value, wrapper } = mountSetup(() =>
      useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
    );
    await value.ready;
    value.runner.tasks.value = [':jar'];
    expect(value.runner.available.value).toBe(false);
    let finish!: (snapshot: JavaProjectSnapshot) => void;
    mocks.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    finish({ ...active, revision: 2, taskId: 'next' });
    await flushPromises();
    expect(value.snapshot.value?.taskId).toBe('next');
    mocks.run.mockResolvedValue({ ...active, revision: 3, taskId: 'next', active: false, phase: 'succeeded' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(value.runner.available.value).toBe(true);
    expect(value.runner.tasks.value).toEqual([':jar']);
    expect(value.runner.recent.value).toEqual([]);
    expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read', 'read', 'read']);

    mocks.run.mockResolvedValue({ ...active, revision: 4 });
    await value.read();
    expect(value.runner.available.value).toBe(false);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('shares one pending read and prevents it from overwriting a completed operation', async () => {
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await mounted.value.ready;
  let deliver!: (snapshot: JavaProjectSnapshot) => void;
  mocks.run.mockImplementation((action) =>
    action.kind === 'read'
      ? new Promise((resolve) => {
          deliver = resolve;
        })
      : Promise.resolve({ ...result, revision: 2, output: 'operation output' }),
  );
  const first = mounted.value.read(),
    second = mounted.value.read();
  expect(first).toBe(second);
  await mounted.value.detect();
  deliver({ ...result, output: 'earlier read' });
  await Promise.all([first, second]);
  expect(mounted.value.snapshot.value?.output).toBe('operation output');
  expect(mocks.run.mock.calls.filter(([action]) => action.kind === 'read')).toHaveLength(2);
});
it('restores a failed build action and synchronizes before confirming its new outputs', async () => {
  const restored: JavaProjectSnapshot = {
    ...result,
    phase: 'offlineFailed',
    operation: { kind: 'build', tasks: [':library:jar'], arguments: [], online: false },
    stale: true,
    error: { code: 'java_project.offline', message: 'cache unavailable', location: null },
  };
  const order: string[] = [];
  mocks.run.mockImplementation(async (action) => {
    order.push(action.kind);
    return action.kind === 'read'
      ? restored
      : {
          ...restored,
          phase: 'succeeded',
          stale: action.kind === 'refresh',
          error: null,
          artifacts: ['M:/sample/jars/sample.jar'],
          deployTargets: ['jars/sample.jar'],
          configuration: 'fresh',
        };
  });
  mocks.choose.mockImplementation(async () => {
    order.push('confirm');
    return 'build';
  });
  const mounted = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await mounted.value.ready;
  await mounted.value.retry();
  expect(order).toEqual(['read', 'refresh', 'sync', 'confirm', 'build']);
  expect(mocks.run).toHaveBeenLastCalledWith({
    kind: 'build',
    tasks: [':library:jar'],
    arguments: [],
    online: true,
    configuration: 'fresh',
  });
});
it('keeps project selection diagnostics separate from successful task results', async () => {
  const changed = vi.fn(async () => {});
  mocks.run.mockResolvedValue({
    ...result,
    configurationError: { code: 'java_project.selection', message: 'choose a project', location: null },
  });
  const mounted = mountSetup(() => useJavaProject({ changed, open: async () => {}, prepare: async () => true, deploy: async () => {} }));
  await mounted.value.ready;
  await mounted.value.sync();
  expect(mounted.value.snapshot.value?.phase).toBe('succeeded');
  expect(mounted.value.snapshot.value?.error).toBeNull();
  expect(mocks.warning).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
});

it('groups local build errors in source order, keeps separate columns and reports navigation failures', async () => {
  const path = 'M:/sample/src/Alpha.java';
  const first = { path, line: 2, column: 4, message: 'error: first' };
  const second = { path: 'M:\\sample\\src\\alpha.java', line: 2, column: 12, message: 'error: second' };
  const script = { path: 'M:/sample/build.gradle', line: 8, column: null, message: '' };
  mocks.run.mockResolvedValue({
    ...result,
    error: { code: 'java_project.execution', message: 'exit', location: { path, line: 2, column: null } },
    locations: [first, script, { ...first, path: 'M:/sample/../outside.java' }, second, first, { ...first, path: 'M:/sample2/Other.java' }],
  });
  const open = vi.fn().mockRejectedValue(new Error('moved file'));
  const { value } = mountSetup(() => useJavaProject({ changed: async () => {}, prepare: async () => true, deploy: async () => {}, open }));
  await value.ready;
  expect([...value.locations.value.values()]).toEqual([
    { label: 'src/Alpha.java', entries: [first, second] },
    { label: 'build.gradle', entries: [script] },
  ]);
  await value.open(path, 2, 12);
  expect(open).toHaveBeenCalledWith(path, 2, 12);
  expect(mocks.error).toHaveBeenCalledWith(expect.any(Error), '打开工程文件失败');
});

it('runs a snapshot of ordered selections and recalls eight distinct Gradle requests offline', async () => {
  const current: JavaProjectSnapshot = { ...result, gradle: { source: 'system', path: 'gradle.bat' }, deployTargets: ['jars/main.jar'] };
  mocks.run.mockImplementation(async (action) => (action.kind === 'build' ? { ...current, operation: action, taskId: 'ran' } : current));
  const prepare = vi.fn(async () => true);
  const { value } = mountSetup(() => useJavaProject({ changed: async () => {}, open: async () => {}, deploy: async () => {}, prepare }));
  await value.ready;
  const runner = value.runner;
  expect(runner.target.value).toBe('jars/main.jar');
  expect(runner.available.value).toBe(false);
  runner.tasks.value = [':two', ':one'];
  runner.argumentsText.value = '-Pnote=project name\r\n \n:test';
  const task = runner.execute();
  runner.tasks.value.reverse();
  runner.argumentsText.value = '-Pafter';
  await task;
  const selection = { tasks: [':two', ':one'], arguments: ['-Pnote=project name', ':test'] };
  expect(mocks.run).toHaveBeenLastCalledWith({ kind: 'build', online: false, configuration: 'configuration', ...selection });
  expect(runner.recent.value).toEqual([selection]);
  expect(runner.argumentsText.value).toBe('-Pafter');
  await runner.execute();
  runner.recall(runner.recent.value[1]!);
  expect(runner.argumentsText.value).toBe('-Pnote=project name\n:test');
  await runner.execute();
  expect(runner.recent.value).toHaveLength(2);
  expect(runner.recent.value[0]).toEqual(selection);
  for (let i = 0; i < 9; i++) await value.build([':task' + i]);
  expect(runner.recent.value.map((item) => item.tasks[0])).toEqual(Array.from({ length: 8 }, (_, i) => ':task' + (8 - i)));
  prepare.mockResolvedValue(false);
  await value.build([':cancelled']);
  expect(runner.recent.value[0]!.tasks).toEqual([':task8']);
  mocks.run.mockResolvedValue({ ...current, mode: 'manual', deployTargets: ['jars/a.jar', 'jars/b.jar'] });
  await value.read();
  expect(runner.target.value).toBeNull();
  prepare.mockResolvedValue(true);
  await runner.execute();
  expect(mocks.run).toHaveBeenLastCalledWith({ kind: 'build', online: false, configuration: 'configuration', tasks: [], arguments: [] });
  expect(runner.recent.value[0]!.tasks).toEqual([':task8']);
});

it('checks only the visible target and rejects results from an earlier choice or a released view', async () => {
  const first = 'jars/first.jar',
    second = 'jars/second.jar';
  mocks.run.mockResolvedValue({ ...result, deployTargets: [first, second] });
  const { value } = mountSetup(() =>
    useJavaProject({ changed: async () => {}, open: async () => {}, prepare: async () => true, deploy: async () => {} }),
  );
  await value.ready;
  let release!: (state: JavaDeployState) => void;
  const current: JavaDeployState = {
    target: { path: 'M:/sample/' + second, fingerprint: 'new' },
    bytes: 30,
    declared: true,
    changedArtifacts: ['modified'],
    history: [],
    previous: null,
  };
  const stale = { ...current, target: { path: 'M:/sample/' + first, fingerprint: null } };
  mocks.inspect
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue(current);
  const visible = ref(true);
  const mounted = mountSetup(() => useDeploymentCheck(value, () => visible.value));
  const check = mounted.value;
  await flushPromises();
  expect(mocks.inspect).not.toHaveBeenCalled();
  value.runner.target.value = first;
  await flushPromises();
  expect(check.checking.value).toBe(true);
  value.runner.target.value = second;
  await flushPromises();
  release(stale);
  await flushPromises();
  expect(check.state.value).toEqual(current);
  expect(check.checking.value).toBe(false);
  visible.value = false;
  value.snapshot.value!.revision++;
  await flushPromises();
  expect(mocks.inspect).toHaveBeenCalledTimes(2);
  expect(check.state.value).toEqual(current);
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  visible.value = true;
  await flushPromises();
  expect(check.checking.value).toBe(true);
  expect(check.state.value).toEqual(current);
  release(current);
  await flushPromises();
  value.runner.target.value = first;
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await flushPromises();
  expect(check.state.value).toBeNull();
  value.runner.target.value = second;
  await flushPromises();
  release(stale);
  await flushPromises();
  expect(check.state.value).toEqual(current);
  mocks.inspect.mockRejectedValueOnce(new Error('文件占用'));
  check.refresh();
  await flushPromises();
  expect(check.problem.value).toContain('文件占用');
  expect(check.state.value).toBeNull();
  value.snapshot.value!.revision++;
  await flushPromises();
  expect(check.problem.value).toBe('');
  expect(check.state.value).toEqual(current);
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  check.refresh();
  await flushPromises();
  mounted.wrapper.unmount();
  release(stale);
  await flushPromises();
  expect(check.state.value).toBeNull();
});
it('names the exact reviewed versions, separates unsaved inputs and confirms each restore independently', async () => {
  const target = 'jars/sample.jar';
  const path = result.modRoot + '/' + target,
    dirty = ref<string[]>(['M:/sample/README.md']);
  const key = { entryId: 17, revision: 42 },
    base = { path, fingerprint: 'after' };
  const request = { sessionId: 'one', modRoot: result.modRoot, artifact: key, target, baseVersions: [base] };
  const before = { path, id: '17', fingerprint: 'before', bytes: 150 };
  const saved = vi.fn(async () => {}),
    changed = vi.fn(async () => {});
  mocks.run.mockResolvedValue({
    ...result,
    sources: ['M:/sample/src'],
    buildFiles: ['M:/sample/build.gradle'],
    build: { id: 'built', mode: 'gradle', task: ':jar', artifacts: [before], inputsChanged: false, milliseconds: 10 },
  });
  mocks.preview.mockResolvedValue({ source: before, request, declared: false, exists: true, targetBytes: 160 });
  const { value } = mountSetup(() =>
    useJavaProject({
      changed,
      open: async () => {},
      prepare: async () => true,
      deploy: saved,
      dirtyPaths: () => dirty.value,
    }),
  );
  await value.ready;
  expect(value.buildWarning.value).toBe('');
  dirty.value = ['m:/sample/src/Change.java'];
  expect(value.buildWarning.value).toContain('未保存');
  expect(value.buildWarning.value).toContain('先保存');
  expect(value.buildWarning.value).toContain('重新构建');
  dirty.value = ['M:/sample/build.gradle'];
  value.snapshot.value!.build!.inputsChanged = true;
  mocks.choose.mockResolvedValueOnce(null);
  await value.deploy('built', target);
  expect(mocks.choose.mock.calls.at(-1)![0].content).toMatch(/未列入.*\n.*已变化.*未保存/);
  expect(saved).not.toHaveBeenCalled();
  mocks.choose.mockResolvedValueOnce(null);
  await value.deploy(key, target);
  const prompt = mocks.choose.mock.calls.at(-1)![0];
  expect(prompt.title).toBe('恢复上一版 Java 产物？');
  expect(prompt.content).toMatch(/#17.*\n150 字节 · before\n.*sample.jar\n覆盖 160 字节 · after/);
  expect(prompt.content).not.toContain('未保存');
  expect(prompt.content).toContain('文件历史');
  expect(prompt.content).toContain('当前文件');
  expect(saved).not.toHaveBeenCalled();
  mocks.choose.mockResolvedValueOnce('deploy');
  await value.deploy(key, target);
  expect(saved).toHaveBeenCalledOnce();
  expect(saved).toHaveBeenCalledWith(request);
  expect(changed).not.toHaveBeenCalled();
  expect(mocks.run.mock.calls.map(([action]) => action.kind)).toEqual(['read']);
});
