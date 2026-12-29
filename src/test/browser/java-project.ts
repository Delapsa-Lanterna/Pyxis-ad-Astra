import type {
  GameLogChunk,
  GameLogCursor,
  JavaProjectAction,
  JavaProjectSnapshot,
  JavaDeployPreview,
  JavaDeploy,
  JavaArtifact,
  JavaDeployState,
  JavaProjectChange,
} from '@/shared/types/java-project.types';
import { isJarTarget } from '@/domain/java-project';
import type { WorkspaceProject } from './project';
import { browserDisk, browserDeployPath } from './code-files';
import { stableDeepEqual } from '@/shared/lib/stable-compare';

import { normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';

const deployLabel = '部署 Java 产物';
export function createJavaProjectPreview() {
  const entries = new Map<string, JavaProjectSnapshot>();
  function run(project: WorkspaceProject, action: JavaProjectAction) {
    const root = project.manifest.modRoot;
    let entry = entries.get(root);
    if (!entry) {
      entry = {
        revision: 1,
        modRoot: root,
        version: '1',
        mode: root.endsWith('starsector-core') ? 'core' : 'manual',
        settings: { buildMode: 'manual', sources: null, libraries: [], primaryJar: null, gradle: null, project: null },
        sources: [root + '/src'],
        libraries: [],
        gameJars: [],
        artifacts: [],
        tasks: [],
        choices: [],
        selectedProject: null,
        sourceCount: [...project.textFiles.keys()].filter((path) => path.endsWith('.java')).length,
        missing: [],
        javaPath: 'M:/sample-game/jre/bin/java.exe',
        gradle: null,
        gradleError: null,
        target: '17',
        buildFiles: [],
        stale: false,
        configuration: 'preview-configuration',
        configurationError: null,
        primaryJar: null,
        deployTargets: [],
        active: false,
        phase: 'idle',
        operation: null,
        taskId: null,
        taskMode: 'manual',
        task: '',
        exitCode: null,
        output: '',
        locations: [],
        logPath: null,
        error: null,
        milliseconds: 0,
        build: null,
      };
      entries.set(root, entry);
    }
    if (action.kind === 'save') {
      if (action.settings.primaryJar !== null && !isJarTarget(action.settings.primaryJar))
        throw new Error('主 JAR 请选择项目内以 .jar 结尾的相对路径');
      entry.settings = action.settings;
    }
    entry.mode = root.endsWith('starsector-core') ? 'core' : entry.settings.buildMode;
    const hasWrapper = entry.mode === 'gradle' && project.textFiles.has(root + '/build.gradle');
    entry.gradleError =
      entry.mode === 'gradle' && !hasWrapper
        ? { code: 'java_project.gradle_missing', message: '浏览器样本没有 Gradle Wrapper', location: null }
        : null;
    if (hasWrapper) {
      entry.gradle = { path: root + '/gradlew.bat', source: 'wrapper' };
      entry.buildFiles = [root + '/build.gradle'];
      entry.sources = [];
      entry.tasks = [
        { path: ':inspectAssets', group: 'assets', description: 'Inspect project assets' },
        { path: ':tools:writeIndex', group: null, description: 'Write an asset index' },
      ];
    } else {
      entry.gradle = null;
      entry.buildFiles = [];
      entry.tasks = [];
    }
    if (action.kind === 'save') {
      entry.phase = 'succeeded';
      entry.sources = (action.settings.sources ?? ['src']).map((path) => (path.startsWith(root) ? path : root + '/' + path));
      entry.revision++;
    }
    const jars = project.manifest.modInfo?.jars;
    entry.gameJars = Array.isArray(jars) ? jars.filter((jar): jar is string => typeof jar === 'string') : [];
    const primary = entry.settings.primaryJar ?? (entry.gameJars.length === 1 ? entry.gameJars[0]! : null);
    entry.primaryJar = primary && isJarTarget(primary) ? primary : null;
    const targets = entry.settings.primaryJar ? [...entry.gameJars, entry.settings.primaryJar] : entry.gameJars;
    const seen = new Set<string>();
    entry.deployTargets = targets.filter((path) => {
      const key = normalizeFsPath(path);
      if (!isJarTarget(path) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (action.kind === 'detect') {
      entry.taskMode = entry.settings.buildMode;
      entry.taskId = 'preview-detect';
      entry.task = '检测环境';
      entry.phase = 'succeeded';
      entry.output = entry.mode === 'gradle' ? 'Gradle 9.7.0' : 'java.specification.version = 17';
    }
    if (action.kind === 'build') {
      entry.taskMode = entry.settings.buildMode;
      entry.taskId = 'preview-build';
      entry.operation = action;
      const suffix = entry.build ? '-' + entry.revision : '';
      entry.build = {
        mode: entry.settings.buildMode,
        id: 'preview-build',
        task: entry.mode === 'gradle' ? action.tasks.concat(action.arguments).join(' ') : 'javac + jar',
        milliseconds: 18,
        inputsChanged: false,
        artifacts:
          entry.mode === 'gradle'
            ? []
            : [
                {
                  id: 'preview-jar' + suffix,
                  path: root + '/tool-output/sample.jar',
                  bytes: 842,
                  fingerprint: 'preview-artifact' + suffix,
                },
              ],
      };
      entry.phase = 'succeeded';
      entry.task = entry.build.task;
      entry.exitCode = 0;
      entry.output = entry.mode === 'gradle' ? 'Completed: ' + entry.task : 'javac --release 17 -encoding UTF-8 -proc:none\njar --create';
      entry.revision++;
    }
    return entry;
  }
  function inspect(project: WorkspaceProject, target: string): JavaDeployState {
    const entry = run(project, { kind: 'read' });
    if (!entry.deployTargets.includes(target)) throw new Error('请选择主 JAR 或 mod_info.json 的 jars 数组中列出的文件');
    const path = browserDeployPath(project, target);
    const writes = project.history.undoStack;
    let last = writes.length - 1;
    while (last >= 0 && !writes[last]!.paths.some((affected) => pathBelongsToRoot(path, affected))) last--;
    const change = project.snapshots[last]?.fileChange;
    const jar = project.jars.get(path);
    return {
      target: project.version(path),
      bytes: jar?.bytes ?? new TextEncoder().encode(project.textFiles.get(path) ?? '').length,
      declared: entry.gameJars.includes(target),
      changedArtifacts: [],
      history: writes.filter((item) => item.label === deployLabel && item.paths.includes(path)).reverse(),
      previous:
        change?.deployed && (change.before.jars.has(path) || change.before.text.has(path))
          ? { entryId: writes[last]!.id, revision: project.history.revision }
          : null,
    };
  }
  function resolve(project: WorkspaceProject, artifact: JavaDeploy['artifact'], target: string) {
    const { sessionId, modRoot } = project.manifest;
    const state = inspect(project, target);
    const path = state.target.path;
    let source: JavaArtifact | undefined, content: string | undefined;
    if (typeof artifact === 'string') {
      source = entries.get(modRoot)!.build?.artifacts.find((item) => item.id === artifact);
      if (!source) throw new Error('构建产物已变化，请重新选择');
    } else {
      if (!stableDeepEqual(artifact, state.previous)) throw new Error('文件历史已更新，请重新确认');
      const change = project.snapshots[project.history.undoStack.findIndex((item) => item.id === artifact.entryId)]!.fileChange!;
      if (change.deployed !== state.target.fingerprint) throw new Error('部署目标已变化，请重新确认');
      const previous = change.before.jars.get(path);
      content = change.before.text.get(path);
      source = {
        id: String(artifact.entryId),
        path,
        bytes: previous?.bytes ?? new TextEncoder().encode(content).length,
        fingerprint: previous?.fingerprint ?? 'text-' + artifact.entryId,
      };
    }
    const preview: JavaDeployPreview = {
      source,
      exists: state.target.fingerprint !== null,
      declared: state.declared,
      targetBytes: state.bytes,
      request: { sessionId, modRoot, artifact, target, baseVersions: [state.target] },
    };
    return { preview, content };
  }
  function deploy(project: WorkspaceProject, input: JavaDeploy) {
    const { artifact, target } = input;
    const {
      preview: { source, request },
      content: text,
    } = resolve(project, artifact, target);
    if (!stableDeepEqual(input, request)) throw new Error('部署目标或内容已变化，请重新确认');
    const current = request.baseVersions[0]!,
      path = current.path;
    const before = browserDisk(project.manifest.modRoot, project.textFiles, project.directories, project.jars);
    const paths = current.fingerprint === source.fingerprint ? [] : [path];
    if (paths.length) {
      if (text !== undefined) {
        project.jars.delete(path);
        project.textFiles.set(path, text);
      } else {
        project.textFiles.delete(path);
        project.jars.set(path, { bytes: source.bytes, fingerprint: source.fingerprint });
      }
    }
    return project.write(null, null, paths, {
      fileChange: { label: deployLabel, paths, rename: null, before, deployed: source.fingerprint },
    });
  }

  function gameLog(project: WorkspaceProject, previous: GameLogCursor | null): GameLogChunk {
    const root = project.manifest.starsectorRoot;
    if (!root) throw new Error('请先为当前项目指定游戏目录');
    const path = root + '/starsector-core/starsector.log';
    if (!project.manifest.modRoot.endsWith('/code_sample'))
      return { path, start: 0, append: false, clippedLine: false, cursor: null, bytesBase64: '' };
    const bytes = new TextEncoder().encode(
      '0    [main] INFO  beta.Entry  - 演示日志\r\n' +
        '1    [main] ERROR alpha.Entry  - 演示故障\r\njava.lang.IllegalStateException: 验证发射器\r\n\tat alpha.Entry.run(Entry.java:4)\r\n' +
        '2    [main] WARN  alpha.Helper  - 演示警告\r\n',
    );
    const cursor = { offset: bytes.length, fingerprint: 'sample-log' };
    const append = stableDeepEqual(previous, cursor);
    return { path, cursor, start: 0, append, clippedLine: false, bytesBase64: append ? '' : btoa(String.fromCharCode(...bytes)) };
  }
  return {
    run,
    gameLog,
    inspect,
    preview: (project: WorkspaceProject, artifact: JavaDeploy['artifact'], target: string) => resolve(project, artifact, target).preview,
    deploy,
    changed(project: WorkspaceProject, paths: string[]): JavaProjectChange | undefined {
      const { modRoot, sessionId } = project.manifest,
        snapshot = entries.get(modRoot);
      if (!snapshot) return;
      const sourcePaths = paths.filter((path) =>
        snapshot.sources.some(
          (root) =>
            pathBelongsToRoot(root, path) || (pathBelongsToRoot(path, root) && (/\.java$/i.test(path) || !project.textFiles.has(path))),
        ),
      );
      const configuration = paths.some((path) => {
        const relative = normalizeFsPath(relativePathFromRoot(modRoot, path));
        return (
          normalizeFsPath(path) === normalizeFsPath(modRoot) ||
          relative === 'mod_info.json' ||
          relative.endsWith('.jar') ||
          (!relative
            .split('/')
            .slice(0, -1)
            .some((part) => ['build', '.gradle', '.git', 'src', 'data', 'graphics', 'sounds', 'jars'].includes(part)) &&
            /(?:\.gradle(?:\.kts)?|\.properties|\.toml|(?:^|\/)gradlew\.bat)$/.test(relative)) ||
          [...snapshot.sources, ...snapshot.libraries, ...snapshot.buildFiles].some((input) => pathBelongsToRoot(input, path))
        );
      });
      if (snapshot.build && (sourcePaths.length || paths.some((path) => [...snapshot.buildFiles, ...snapshot.libraries].includes(path))))
        snapshot.build.inputsChanged = true;
      return configuration || sourcePaths.length ? { modRoot, sessions: [sessionId], sourcePaths, configuration } : undefined;
    },
  };
}
